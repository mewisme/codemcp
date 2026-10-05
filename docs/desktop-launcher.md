# Desktop launcher product contract

CodeMCP Desktop is a Tauri v2 application and native host for the existing Go runtime. It is not a second backend. Runtime state, setup truth, service lifecycle, workspaces, agents, fanout, approvals, integrations, ChatGPT automation, secrets, and install/update semantics remain owned by Go.

The Desktop shell may present, cache, or arrange safe read models locally, but every authoritative operation must map to a canonical runtime contract.

## Frontend baseline and visual direction

The shared frontend stack remains React, TypeScript, Vite, Tailwind CSS, shadcn/Base UI/Radix, React Router, TanStack Table, Recharts, Inter, and react-resizable-panels.

The existing Admin baseline is predominantly flat: neutral page surfaces, hairline borders, shared tokens, no page-level gradients, and shadows/blur reserved mainly for overlays or shell chrome. Desktop should reuse those tokens and component primitives where their semantic role matches, without reusing the Admin shell itself.

Desktop React chrome is shadcn-first: use the repository's `radix-nova` primitives and compositions, semantic CSS variables, Lucide icons, and shared light/dark/system theme. Custom CSS is reserved for native WebView geometry, platform constraints, and narrowly scoped behavior that shared components do not own; it must not duplicate canonical controls.

Desktop uses English product copy unless a later localization contract is introduced.

## Product surfaces and ownership

The frontend package is split by product role:

| Class | Owns | Examples |
| --- | --- | --- |
| Shared | Visual primitives, safe domain models, formatting, semantic status presentation, reusable data/detail views, typed client interfaces | buttons, inputs, dialogs, resizable panels, data table, status badge, page state, JSON/text viewers |
| Admin-only | Browser Admin shell, Admin router, same-origin Admin authentication and HTTP adapter, Admin navigation | current Admin app shell, Admin sidebar, AdminHTTPClient |
| Desktop-only | Tauri shell, native window/tray integration, runtime-target selector, setup presentation, Desktop router, WebSurface presentation, launcher-local preferences | Home, OpenAI Workspace, target switcher, Desktop setup |
| Mini-App-only | Telegram launch/authentication, Telegram transport and Mini App shell | Telegram init data, Mini App stream/API adapter |

A module becomes shared only when its semantic role is identical across products. Shared semantics do not require a shared shell, route hierarchy, transport, authentication model, or lifecycle.

## Typed client boundaries

Shared views consume typed domain/client interfaces rather than calling a transport directly.

- **AdminHTTPClient** adapts existing Browser Admin HTTP endpoints.
- **DesktopRuntimeClient** adapts the allowlisted Tauri command/event surface backed by the Go Desktop protocol.
- **MiniAppTelegramClient** adapts the Telegram Mini App transport.

Shared code must not assume `fetch("/api/...")`, a Tauri global, Telegram globals, shell commands, or local service-manager behavior.

Desktop-only setup and runtime-target functions are not added to generic shared interfaces unless another product genuinely supports the same semantic operation.

Session/bootstrap credentials, WebView cookies/storage, raw secret values, and native profile paths never cross into React persistence.

## Desktop information architecture

The Desktop router owns its own route tree:

| Route | Purpose |
| --- | --- |
| `/home` | Control center: attention, running work, runtime health, and connections |
| `/openai` | Primary ChatGPT surface and automatic fanout workspace |
| `/workspaces` | Registered workspaces |
| `/workspaces/:workspaceID/*` | Workspace detail surfaces whose semantics can reuse shared Admin views |
| `/agents` | Managed-agent inventory and detail |
| `/connections` | Integrations, tunnel/upstream/LLM connection surfaces appropriate to Desktop |
| `/activity` | Runtime/tool/execution activity |
| `/activity/:resourceID` | Safe detail view for the selected activity resource |
| `/settings` | Desktop preferences and runtime-backed settings entry point |
| `/settings/setup` | Reopen the setup inventory/dashboard |
| `/settings/advanced/*` | Technical surfaces that should not dominate daily operation |
| `/setup/*` | First-run setup shell before normal Desktop navigation |

`/` redirects to `/home` after setup is complete. When setup is required, Desktop enters `/setup/*` based on canonical setup inspection plus launcher-local onboarding presentation state.

The active runtime target is shell context, not a route segment. Switching targets rebinds data and subscriptions without changing the route where possible. Resource routes that do not exist on the new target fall back to their nearest list surface with an explicit context-change notice.

## Launcher-local preference ownership

Only presentation and native-launcher choices are launcher-local:

- selected runtime target;
- last normal route and last setup step;
- setup schema/version and UI completion markers;
- skipped recommended/optional setup item IDs;
- sidebar collapsed state;
- resizable panel sizes and fanout panel collapsed state;
- selected child-agent tab;
- window size/position where supported;
- theme preference if Desktop chooses to override system;
- close-to-tray and launch-at-login preferences;
- launcher update preference;
- launcher-managed OpenAI WebView profile identity.

Launcher-local state must not be written into Go config simply to persist UI layout.

The launcher must not locally assert runtime readiness, workspace existence, setup completion, agent lifecycle, approval state, connection health, or service state. Those remain runtime read models.

## Build and artifact contract

The shared package is intended to live at `desktop/` with three explicit Vite targets.

Expected script contract:

- `dev` and `dev:desktop`: Desktop Vite development target;
- `build` and `build:desktop`: Desktop web assets only;
- `dev:admin`: Browser Admin development target;
- `build:admin`: Browser Admin embed assets;
- `dev:mini-app`: Telegram Mini App development target;
- `build:mini-app`: Telegram Mini App embed assets;
- `build:embedded`: Admin plus Mini App assets required by Go embedding;
- existing lint, typecheck, unit, coverage, formatting, and Playwright commands remain frontend-only.

Artifact ownership:

- Desktop Vite assets: launcher-private web assets consumed by Tauri; never written to Go embed directories.
- Browser Admin: `internal/interface/web/dist`, still embedded by Go.
- Telegram Mini App: `internal/telegram/mini-app-dist`, still embedded by Go.
- Tauri/native packages: launcher-only artifacts.
- Go installers/runtime binaries: separate runtime artifacts and the only authority for runtime install/update/remove.

Go build/test/run/up/restart flows may invoke `build:embedded` when required, but must never require Rust/Tauri.

## Platform capability expectations

### Windows — Tier 1

Windows is the reference Desktop platform.

- Tauri v2 is the native framework.
- WebView2 is the preferred Desktop WebSurface engine.
- Child WebViews are preferred when they satisfy focus, bounds, visibility, profile sharing, evaluation, keyboard/IME, clipboard, and lifecycle requirements.
- The current native adapter uses Tauri child WebViews for those primitives. Windows acceptance covers three simultaneous WebView2 children, exact logical-to-physical bounds, parent resize, native hide/show state, focus across all three surfaces, WebView2 keyboard events, IME composition through the native Chromium input protocol, Windows system-clipboard paste, shared/persistent browser state, navigation/evaluation, and coexistence with the React shell.
- All OpenAI child WebViews use one launcher-owned persistent WebView2 data directory. Same-process session cookies plus persistent cookies/local storage are verified across sibling surfaces, and persistent state is verified across launcher restart without exporting cookie values or browser storage across the native/runtime boundary.
- React chrome and native child WebViews coexist through reserved, non-overlapping native rectangles. Launcher overlays that intersect a live child rectangle must hide that child while the overlay is active; the product does not rely on arbitrary DOM-over-WebView stacking.
- A lower-level Windows WebView2 adapter remains an evidence-driven fallback only if a future required native behavior cannot be satisfied through the Tauri child-WebView adapter. The accepted Windows primitive set does not currently require that fallback.
- Windows-native and each compatible WSL distribution are distinct selectable runtime targets.
- Runtime-target switching must preserve launcher-owned OpenAI profile identity while rebinding runtime-owned data.

### Linux and macOS

Linux and macOS use Tauri-native WebView adapters and native local runtime attachment where capabilities are proven.

They must advertise only verified WebSurface capabilities. Missing native WebSurface features degrade explicitly and preserve the existing Go Chromium/CDP fallback rather than claiming Windows parity.

## Wireframes

These wireframes define hierarchy and state ownership, not implementation code.

### First-run setup

Approved layout: persistent left stepper, right content.

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ CodeMCP Setup                                             Target: Windows ▾ │
├───────────────────────┬──────────────────────────────────────────────────────┤
│ 1 Welcome          ✓  │ Runtime                                              │
│ 2 System           ✓  │ Select or attach the runtime target.                 │
│ 3 Runtime          ●  │                                                      │
│ 4 ChatGPT             │ ┌──────────────────────────────────────────────────┐ │
│ 5 Clients             │ │ Windows native                     Ready         │ │
│ 6 Integrations        │ │ Ubuntu (WSL)                       Available     │ │
│ 7 Preferences         │ └──────────────────────────────────────────────────┘ │
│ 8 Finish              │                                                      │
│                       │ Runtime readiness: supplied by CodeMCP runtime        │
│ Required / Optional   │                                                      │
│ semantics visible     │                         Back   Continue               │
└───────────────────────┴──────────────────────────────────────────────────────┘
```

Rules:

- Required items can block Continue/Finish only from canonical setup inspection/verification.
- Recommended and optional items expose **Skip for now**.
- Skipped optional items are neutral, not warnings.
- Existing configuration is shown as already configured when Go reports it.
- Resume position is launcher-local; actual readiness is always re-read from Go.

Setup-step semantics are explicit and do not require a one-to-one Go `SetupStep` for every presentation page:

| UI step | Importance | Canonical authority | Completion semantics |
| --- | --- | --- | --- |
| Welcome | presentation | launcher | local acknowledgement only; never readiness |
| System | required | selected runtime target + `core.runtime` system component | blocks only when canonical target/system state is incompatible or unavailable |
| Runtime | required | Go `core.runtime` setup step | blocks until canonical setup verification is ready |
| ChatGPT | recommended | `integration.chatgpt-web.status`, `integration.chatgpt-web.doctor`, login/logout operations, and Desktop profile status | may be skipped; UI never infers authentication or WebSurface readiness |
| Clients | optional | canonical MCP/auth/tunnel/runtime read models and operations shown as connection guidance | presentation completion only; never claims that an external client was configured or connected |
| Integrations | recommended/optional by item | Go setup inventory for RTK, CodeGraph, and CF Tunnel plus canonical integration operations | each item follows its Go-provided importance/readiness; optional skips stay local |
| Preferences | optional | launcher preference store for launcher-owned settings; canonical Go settings for runtime-owned settings | local presentation completion; runtime settings use canonical operations |
| Finish | presentation | aggregate verification of required canonical setup/readiness | enabled only when required canonical checks pass |

The ChatGPT and Clients pages therefore do not create new setup authorities. ChatGPT consumes existing runtime operations. Clients is a guided connection surface whose local completion state cannot be used as evidence that an external client is ready.

### Home

Recommended layout: Desktop sidebar + persistent active-target control, then an attention-first control center.

```text
┌──────────────┬───────────────────────────────────────────────────────────────┐
│ Home      ●  │ Target: Ubuntu (WSL) ▾                    Connected          │
│ OpenAI       ├───────────────────────────────────────────────────────────────┤
│ Workspaces   │ Home                                                          │
│ Agents       │                                                               │
│ Connections  │ ┌─ Needs attention ─────────────────────────────────────────┐ │
│ Activity     │ │ 1 approval pending                     Review approval     │ │
│ Settings     │ └────────────────────────────────────────────────────────────┘ │
│              │                                                               │
│              │ ┌─ Running work ───────────┐ ┌─ Runtime ───────────────────┐ │
│              │ │ Agents / executions      │ │ Health, version, uptime      │ │
│              │ │ from canonical events    │ │ canonical runtime read model │ │
│              │ └──────────────────────────┘ └──────────────────────────────┘ │
│              │                                                               │
│              │ ┌─ Connections ─────────────────────────────────────────────┐ │
│              │ │ ChatGPT / tunnel / integrations — runtime-backed status  │ │
│              │ └────────────────────────────────────────────────────────────┘ │
└──────────────┴───────────────────────────────────────────────────────────────┘
```

At narrow width the sidebar becomes a drawer and cards stack in the same priority order. Home never derives “healthy”, “pending”, or “running” from local timing heuristics.

### OpenAI Workspace

Approved layout: primary surface left; right fanout panel appears automatically when canonical child-agent/surface events exist.

```text
┌──────────────┬───────────────────────────────────────────────────────────────┐
│ OpenAI    ●  │ Target: Windows native ▾                    Connected        │
│              ├───────────────────────────────────────────────────────────────┤
│              │ Primary ChatGPT                 ║ Agent A | Agent B | Agent C│
│              │                                 ║────────────────────────────│
│              │                                 ║ Child ChatGPT surface      │
│              │                                 ║                            │
│              │                                 ║ State: running             │
│              │                                 ║ Workspace: canonical ID    │
│              │                                 ║ Cancel                     │
│              │                                 ║                            │
│              │              WebSurface         ║         WebSurface         │
│              │                                 ║                            │
│              │                                 ║                            │
│              │                                 ║                            │
│              │                                 ║                            │
└──────────────┴─────────────────────────────────╫────────────────────────────┘
                                                ⇆ resizable
```

Without child surfaces, the primary surface expands to the full workspace width. Hiding/collapsing a child tab is presentation-only. Cancel is an explicit Go managed-agent operation. Agent state, retention, workspace association, and surface availability come from canonical events.

### Runtime target switch

Recommended layout: shell-level popover/dialog from the persistent target control, not a settings-only page.

```text
                         ┌─ Switch runtime target ───────────────────────────┐
Target: Ubuntu (WSL) ▾ → │ Current                                           │
                         │ ● Ubuntu (WSL)              Connected             │
                         │                                                   │
                         │ Available                                         │
                         │ ○ Windows native            Ready                 │
                         │ ○ Debian (WSL)              Stopped               │
                         │                                                   │
                         │ Selecting a target validates it before cutover.   │
                         │ The previous runtime is not stopped automatically.│
                         │                                                   │
                         │                            Cancel   Switch target  │
                         └───────────────────────────────────────────────────┘
```

Discovery state, compatibility, readiness, validation, attach/start behavior, and errors come from native discovery plus Go runtime contracts. React does not run PowerShell, `wsl.exe`, service managers, or shell probes.

### Degraded shell state

Recommended layout: retain navigation and target identity, replace stale action areas with an explicit recovery surface.

```text
┌──────────────┬───────────────────────────────────────────────────────────────┐
│ Home      ●  │ Target: Ubuntu (WSL) ▾                     Degraded         │
│ OpenAI       ├───────────────────────────────────────────────────────────────┤
│ Workspaces   │ Runtime connection needs attention                           │
│ Agents       │                                                               │
│ Connections  │ ┌───────────────────────────────────────────────────────────┐ │
│ Activity     │ │ Runtime unavailable / incompatible / setup required      │ │
│ Settings     │ │                                                           │ │
│              │ │ Detail: canonical runtime/target reason                  │ │
│              │ │ Last safe snapshot may be shown read-only and labeled.   │ │
│              │ │                                                           │ │
│              │ │ Retry   Open Setup   Switch Target   Update (if offered) │ │
│              │ └───────────────────────────────────────────────────────────┘ │
└──────────────┴───────────────────────────────────────────────────────────────┘
```

Actions are rendered only when the corresponding native/runtime capability is offered. Stale data cannot trigger mutations. Reconnecting, missing, stopped, incompatible, update-required, setup-required, and WebSurface-host-loss states remain distinguishable instead of collapsing to a generic “offline”.

## UI validation rules

- Active runtime target remains visible in normal and degraded Desktop states.
- Desktop uses existing shared controls before introducing new primitives.
- Flat page surfaces use hairline borders and spacing consistent with the current Admin token system; shadows stay with overlays/native chrome.
- At 375px, navigation becomes a drawer, target identity stays reachable, setup keeps step identity visible, Home stacks by priority, and OpenAI fanout uses a single visible surface with an explicit tab/surface switcher rather than squeezing two unusable WebViews side by side.
- Loading, empty, error, disconnected, connecting, reconnecting, and degraded states must be explicit where applicable.
- UI state never upgrades a backend state. Presentation can say “selected”, “hidden”, “skipped”, or “collapsed”; it cannot locally declare a runtime ready, an agent cancelled, an approval resolved, or setup complete.
