# Cross-client management source inventory — Phase 1 baseline (2026-10-16)

This is a **source and ownership inventory**, not an assertion of Desktop parity. `source-audit-hardening-2026-10` (17/17) and `runtime-status-lifecycle-foundation` (14/14) are both in `.cm/plans/done`. `cross-client-management-parity` must not mark a row live solely because a Go operation, CLI command, generic Advanced JSON form or an MCP tool exists. A live row in the later coverage gate needs a typed Desktop adapter, discoverable normal/developer-scoped route, authorized action, input/response schema and tests. Current uncovered rows remain **gaps**.

## Source authorities and invariant distinctions

| Authority | Actual source, scope and baseline | Desktop proof at Phase 1 |
| --- | --- | --- |
| Go canonical operations | `internal/capability/{catalog,model,owners,surfaces,inventory,parity}.go`, `internal/application/*operations.go`; canonical ID, audience, authorization, risk/confirmation, effects and accepted CLI paths; runtime operator vs reviewer. | Classification only; `SurfaceDesktop.Active` remains false. |
| CLI | `internal/cli/root.go`, `internal/cli/command_catalog_export.go`, `internal/commandcatalog/manifest.gen.json.gz`; operation classification and legacy/accepted paths. | CLI reachability does not imply a Desktop control. |
| TUI | `internal/interface/tui/{actions,reachability}.go`, `internal/interface/tui/page`; existing command-backed actions, resource navigation and offline service manager. | UI is a separate client; does not prove Desktop reachability. |
| Telegram | `internal/telegram/{navigation,reachability,system_instructions,workspace_approval}.go`, `internal/capability/telegram_rollout.go`; authorized chats, signed owner callbacks and operation dispatch. | Bot/reviewer scope is **not** a Desktop principal or runtime operator token. |
| Runtime status/lifecycle | `internal/runtime/statussync`, `internal/runtime/controlserver/sync_status.go`, `internal/app/{component_catalog,component_status_read,component_action}.go`; target/run/workspace filtered status and component command fences. | Only server-authenticated Go owner may grant actions; `Eligibility` is not authorization. |
| MCP and agent protocol | `internal/tools`, MCP tool/resource registries, managed agent runtime; agent claim/checkpoint/complete and internal browser session primitives may have no human operator surface. | Classify internal/agent-only, not an unrestricted Desktop operation. |
| Config | `internal/config/{settings,fields}.go`, `internal/application/settings_operations.go`; fields include secret, virtual, derived, read/write, environment and scope restrictions. | Config fields belong Runtime Management, not Desktop-local Settings. |
| Offline install | `internal/application/{install_bootstrap,install_cutover,install_update,uninstall}.go`, `internal/install`, `internal/service`; Go owns transaction/retention. | Existing trusted-binary single-target affordances only; absent-`cm` verified packs/multi-target provisioning belong distribution successor. |
| Native host | `desktop/src-tauri/src/native/runtime/launcher/{discovery,wsl,platform,bootstrap,setup}.rs`, `desktop/src-tauri/src/native`, Tauri IPC; OS/native WebViews belong Rust. | React cannot bypass Tauri trusted-shell or obtain Go runtime bearer. |
| Desktop UI | `desktop/src/{runtime,operator,workspace-management,setup,shell,lib}`, reusable shadcn/ReUI and `desktop/src/shell/system-center.tsx`; includes existing partial screens. | Do not count generic JSON, status badge or setup wizard as complete CRUD/action parity. |

## Full mandatory 24-domain coverage audit

`GAP` means the later typed UI/test proof is **not yet certified**; it does not mean the domain has no existing UI. Operator includes administrator where Go permits it; reviewer is narrower; developer mode is only a presentation filter, not a privilege. Online status must bind RunID, target generation and authorized principal/workspace; offline actions must remain trusted native/service-manager work. The route shown is the intended first-class owner, not proof the route exists yet.

| # | Domain and authoritative Go/native owners | Supported operator/reviewer action family to reconcile | Intended UI and mode | Phase-1 coverage |
| --- | --- | --- | --- | --- |
| 1 | Install/update/uninit/uninstall: `internal/application`, `internal/install` | install, update, inspect, uninit, explicit uninstall, repair if owner supports it; distinguish cleanup and retention | `/runtime` maintenance; normal; missing binary requires native trusted source | GAP; multi-target trusted acquisition **distribution successor** |
| 2 | Runtime targets: native launcher, service manager, runtime control | discover, select/attach, up/down/restart/reload, health and stopped/broken states | `/runtime` target manager; normal, source build developer-only | GAP; distribution owns preinstall/multi-target |
| 3 | Component/service: `app.ComponentDescriptors`, `App.ExecuteComponentAction` | list, status, eligible restart/reconnect/refresh/reset, dependency impact and progress | System Center Services + `/runtime`; normal | GAP; never use status eligibility as grant |
| 4 | Workspaces: workspace stores + application coordinator | register, show/list, relocate, unregister/purge, access grant/revoke | Workspaces; normal, workspace scoped | GAP |
| 5 | Containers: workspace containers | create/rename/delete, membership CRUD, list/show, ACL | Workspaces/Containers; normal | GAP |
| 6 | Project context/CodeGraph workspace index: projectcontext + CodeGraph service | context read, scoped index init/sync/status, source provenance | Workspace context; normal | GAP |
| 7 | Managed agents: agent manager + dispatcher | spawn, get/list, send, wait, cancel, health/generation, completion | Agents; normal, claim/agent internals exempt | GAP |
| 8 | Approvals: approval manager + reviewer operations | list/view/review/deny, explanation, grants and revoke | Approvals; reviewer-confirmed actions | GAP |
| 9 | Executions/processes/completions: execution hub and managers | list/view/follow/cancel/clear, completion inventory/doctor/feed | Agents/Activity; normal | GAP |
| 10 | MCP/tools: MCP HTTP, tool inventory, security | inspect/discover, listener config, authentication and authorized resources | `/runtime` MCP/security; normal | GAP; agent-only tool calls internal |
| 11 | Upstream MCP: `internal/upstream`, application network ops | server CRUD, enable/disable, OAuth, tools/status, refresh | Connections; normal | GAP |
| 12 | LLM: `internal/application/llm_operations.go` | provider CRUD/select/probe, models and protected credentials | Providers/Connections; normal | GAP; browser LLM inference deferred |
| 13 | ChatGPT Web: existing browser integration and tunnel | login/logout/status/doctor, existing profile owner lifecycle | Connections; normal | GAP; shared sessions are LAST plan |
| 14 | Managed integrations: RTK/CodeGraph/TypeSafe/CF | configure/install/remove/probe/status, enable/disable where supported | Integrations; normal | GAP; new packaged assets distribution |
| 15 | Prompts/skills: prompts service, skill inventory/install | global and workspace list/get/CRUD, overrides and trusted install/update/remove | Workspace/Tools; normal, scoped | GAP |
| 16 | Rules/memory/plans: Go authoring and instruction context | scoped inspect/authoring, provenance, authorized edit/delete/recovery | Workspace resources; normal | GAP; managed-agent internal tools exempt |
| 17 | Config: FieldSpec registry and typed application settings | get/list/set, import/export, verify, migration, masked secrets and validation | `/runtime` configuration; normal | GAP; excludes Desktop-local Settings |
| 18 | Security: auth/permissions/token and scope | enable/disable/rotate, grants, protected approvals, redacted audit | `/runtime` security; normal/reviewer by policy | GAP |
| 19 | Notifications: delivery status and configured channels | status, on/off channel settings, diagnosis | `/runtime` notifications; normal | GAP |
| 20 | Telegram: Go Telegram health/setup/pairing | setup/config/logout/diagnostics; topic and Mini App as supported | `/runtime` integrations; normal | GAP |
| 21 | Network/tunnels: Go network, OpenAI and Cloudflare tunnels | listener/exposure, endpoint health, tunnel administration, reconnect | Connections/System Center; normal | GAP |
| 22 | Activity/diagnostics: status hub, event/log/doctor | status/history, logs, trace and diagnostic export, read-only redaction | Activity + `/runtime` diagnostics; normal | GAP; raw probes dev-only |
| 23 | Maintenance: runtime/installer owner | state cleanup, verify, recovery, version, explicit uninstall/retention | `/runtime` maintenance; normal | GAP; do not promise rollback not supported by Go |
| 24 | Desktop native: Rust launcher/WebViews/tray/OS | attachment, native surface, desktop notification, WSL detection | Desktop shell/Setup; normal; source rebuild/low-level probe dev-only | GAP; physical WebView ownership Rust |

## Binding security, availability and mode rules

- **Normal:** human-facing operator/reviewer actions supported by Go with actual authorized scope and confirmation, including complicated runtime maintenance. **Developer-only:** source paths, raw Advanced JSON, WSL build/rebuild, Dev Restart and low-level WebSurface probes. **Internal/agent-only:** trusted claims, checkpoints/completion internals, browser lease primitives and private tool protocols. **Unsupported/future:** missing canonical Go contract, platform-incompatible native integration, new multi-target bootstrap packs and shared ChatGPT chats/LLM inference. These exemptions require stable source proof; no unbounded operation fallback.
- Run binding is not permission: `runtime/statussync.Scope` and `app.ExecuteComponentAction` require authenticated actor, live RunID, target generation and supported operation semantics; Desktop cannot mint grants. Workspace resources must remain scoped to actual registered workspace and membership, with nonexistence/unauthorized responses indistinguishable. Offline native discovery is not equivalent to privileged install/restart authorization.
- Availability classes to prove later: runtime ready, degraded, starting/stopping, stopped, missing executable, broken/incompatible service, unconfigured/disabled, unsupported OS, no WSL target, permission blocked, offline recovery-only. ACK is never an assertion of terminal success. No general application setting or runtime credential belongs in `/settings`; first-run onboarding belongs Setup, post-onboarding config belongs `/runtime`.
- **Explicit phase ownership:** Phase 2 creates the source-derived strict coverage gate; Phases 3–20 implement typed adapters/UI; Phase 21 enables zero-gap Desktop surface only with proof; Phase 22 performs native integration acceptance. The sidebar and module-refactor plans exclusively own route topology and physical directory moves. Distribution/Tauri/native-OS and final ChatGPT shared-session plans retain their named exclusive work.

## Negative and regression cases required by this inventory

Wrong run, stale generation, cross-workspace principal, forged target/claim and operation eligibility; missing Go and unsupported target; disabled/inspect-only service; malicious input and exposed secret fields; denied reviewer mutation; cancellation, restart ACK without readiness and crash recovery; future capability added to source without mapped coverage; raw Advanced/Dev Restart reachable after Developer Mode off; runtime configuration still in Desktop Settings; and per-feature polling accidentally replacing the one Go status hub. Phase 1 records these cases; implementation/CI gates belong Phase 2 onward.