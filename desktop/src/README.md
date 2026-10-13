# Desktop frontend source architecture

This package contains **two distinct React entrypoints** and the native Tauri host.
Structure follows runtime authority and feature ownership; it does not mirror the
retired Browser Admin SPA.

## Entrypoints and build targets

| Target | Entry | Build owner |
| --- | --- | --- |
| Native Desktop | `index.html` → `main.tsx` → `app.tsx` | `../vite.config.ts`, `../src-tauri/` |
| Telegram Mini App | `mini-app.html` → `mini-app/main.tsx` → `mini-app/app.tsx` | `../vite.mini-app.config.ts`, Go Telegram embed |
| Desktop native surface probe | `surface-probe.html` → `surface-probe.ts` | Desktop Vite build |

Paths in this document are relative to `desktop/src/` unless noted.
Desktop owns the root `src/main.tsx` and `src/index.html`; `mini-app/` is the
independent Telegram client. There is **no** Browser Admin `src/App.tsx`,
`src/router.tsx` or production Admin page tree. Do not reintroduce an Admin HTTP client.

## Ownership and import boundaries

| Owner | Source | Responsibility |
| --- | --- | --- |
| Go runtime | repository `internal/application/`, `internal/agent/`, `internal/approval/`, `internal/capability/` | Operations, capability policy, grants/confirmations, agent lifecycle/recovery, secrets and persisted configuration |
| Go Desktop transport | repository `internal/runtime/desktopprotocol/`, `internal/runtime/desktoptransport/` | Wire contracts, session binding, authorization, event streams, WebSurface leases and transport limits |
| Tauri protocol | `../src-tauri/src/protocol/{contract,client,transport}.rs` | Secure native protocol session, control/stream channels, heartbeat and reconnect |
| Tauri native host | `../src-tauri/src/native/` | Runtime discovery/switch, WebView registry/profile/geometry/parking, OS window/tray/notifications, setup bootstrap |
| Desktop React shell | `main.tsx`, `app.tsx`, `shell/`, `runtime/`, `native/`, `native.ts` | Setup-or-shell entry, route/lazy boundaries, sidebar navigation, runtime read models, immutable target-bound operation client and typed native IPC facade |
| Desktop feature UI | `openai/`, `operator/`, `workspace-management/`, `setup/`, `lifecycle/` | Page state, forms, inspector and presentation of Go-owned operations |
| Desktop appearance | `presentation/`, `motion/` | **One** Standard/Canvas presentation state, surface variables, optional effects and reduced-motion policy |
| Telegram client | `mini-app/` | Telegram session and API, independent live feed and mobile UI; no Tauri IPC dependency |
| Shared UI and contracts | `components/`, `lib/`, `hooks/` | Shadcn primitives, narrowly shared compositions, canonical DTOs and transport abstractions |

Use `@/` for shared imports across boundaries and relative paths within one
feature. Keep tests colocated. Extend the existing module owner instead of adding
parallel stores, protocol clients or renderers.

`shell/frame.tsx` owns the single `HashRouter` and presentation provider;
`shell/routes.tsx` owns lazy route boundaries and fallback rendering.
`shell/navigation-model.ts` owns shared route metadata, while `shell/navigation.tsx`
renders the sidebar. `shell/control-center.tsx` coordinates the single runtime
shell, persisted layout, target/session binding and native WebView parking
acknowledgment. `shell/header.tsx` owns connection status and appearance controls;
`shell/command-palette.tsx`, `shell/command-center-catalog.ts`,
`shell/command-center-model.ts` and `shell/use-command-palette.ts` own the
Command-K command center and titlebar events. It searches navigation routes,
native-discovered runtime targets, shell actions and appearance preferences;
its command registry delegates execution to the existing shell state owners.
`Ctrl/Cmd+K` opens it, `>` restricts to actions, `/` to pages, `@` to runtimes,
`#` to settings, and `Alt+P` pins the active result. Pins and recent command IDs
are local UI preferences, not backend resources or authority.
The Command Center uses the shared Canvas surface opacity/blur and a centered
glass dialog. Navigation routes have no single-letter key bindings.
Managed ChatGPT native WebViews install a document-start shortcut guard so
the embedded website cannot consume Ctrl/Cmd+K as its own command.
`shell/settings-page.tsx` with `shell/settings-model.ts` owns
Appearance, Desktop/Notifications/Developer and Setup tab presentation.
The titlebar, shell-local confirmations, layout model and colocated tests live
under `shell/`; runtime operation authority stays in its existing modules.

The runtime-specific flow is:
`DesktopApp` → `DesktopControlCenter` → `useDesktopRuntimeShell` →
`DesktopRuntimeClient.withBinding({ targetId, generation, runId })` →
`native/operator.ts` typed Tauri IPC (also re-exported by `native.ts`) → Rust `RuntimeTargetManager` /
`DesktopProtocolClient` → Go Desktop transport / application dispatcher.

All protected operations require the exact selected target, connection generation
and run ID. Missing/stale binding must fail closed. Rust retains native credentials
and WebView profile/cookies; React must not persist or expose them. Go remains the
only authority for runtime service/config changes, approvals, agent scheduling and
ChatGPT Web DOM automation. Setup inspection before attachment uses its existing
explicit native bootstrap path, not an invented unbound Go operation.

OpenAI primary and child-agent surfaces share the native host/profile. React owns
desired layout and dialogs, while Tauri owns actual child-WebView bounds, visibility,
route activation and **offscreen parking**. A React popup overlapping native content
must wait for the native parking acknowledgment. Hidden live agents remain
authenticated and processing; never replace parking with a reload or implicit cancel.
Standard and Canvas use the **same** component structure and surface configuration,
with Canvas materials/effects applied by the existing presentation owner.

Rust `../src-tauri/src/native/websurface.rs` remains the sole native WebSurface
registry/callback owner. Its `websurface/adapter.rs` owns Tauri/WebView2 controller
I/O, `websurface/bounds.rs` owns logical-to-physical DPI geometry and the usable
offscreen viewport, and `websurface/placement.rs` owns the ordered route-gated
presentation state and UI-thread placement callbacks. `websurface/registry.rs`
contains the sole `DesktopSurfaceHost` runtime-keyed registry and lease lifecycle;
`websurface/contracts.rs` defines strict serde payload shapes,
`websurface/callbacks.rs` dispatches only allowlisted operations, and
`websurface/validation.rs` enforces runtime-scoped identity, owner, bounds and
URL checks. Screenshot, profile and appearance implementations remain in the
same host until their subsequent extraction. A parked child retains its browser
session and native viewport; delayed placement must reread the latest
`route_active` state rather than resurrect a hidden surface.

`openai/workspace.tsx` composes the Go-owned primary/agent read model,
authentication status, Prompts, agent tabs, native presentation and layout without
introducing another runtime authority. Feature-owned modules include
`use-openai-{state,session,prompts,agents,appearance}.ts`,
`workspace-toolbar.tsx`, `agent-tabs.tsx` and `workspace-panels.tsx`.
The shell preserves a lazy route import of this feature and the target-keyed
remount boundary. Under `openai/`,
`native-surface-region.tsx` renders only the native placeholder and
resize/occlusion preview; `use-native-surface-placement.ts` owns DOM rectangle
observation, queued bounds, visibility ordering and native reconciliation;
`use-native-resize.ts` owns the resize state machine and native ACK timeout.
`native-surface-visibility.ts` remains the single ordered per-surface visibility
adapter. Neither extracted module creates WebViews, changes session ownership,
reloads agents or takes over native route activation from `shell/`.

## Shared diagnostics foundation

`diagnostics/collector.ts` is a standalone, transport-neutral, in-memory
collector with a versioned JSON envelope, numeric/boolean-only measurements,
bounded retention and cross-source incident snapshots. `diagnostics/export.ts`
provides the single manual export action in Desktop Developer options.
OpenAI's `openai/surface-diagnostics.ts` is only a WebView2 geometry producer;
future runtime/IPC/setup clients can emit their own namespaced events without
depending on WebView code or creating additional ring buffers. See
`diagnostics/README.md` for the extension and privacy contracts. Cross-process
Go/Rust collection is not enabled by this frontend-only foundation.

## Native IPC contract inventory

The authoritative registration list is
`../src-tauri/src/lib.rs` (`tauri::generate_handler!`), and the current
TypeScript compatibility facade is `native.ts`; its typed adapters live
in `native/{runtime,surfaces,operator,lifecycle,navigation,notifications}.ts`.
Runtime binding and target discovery use `runtime.ts`, canonical Go operations and
read models use `operator.ts`, and the ordered native WebView route gate lives only
in `surfaces.ts`. The facade only re-exports those modules; no second IPC client is
created. Existing Setup native bootstrap commands remain in their dedicated Setup
client. At the audit baseline there were **39 registered Tauri commands** and
**31 direct `invoke()` command IDs** in the original combined facade; the eight
other commands were consumed elsewhere or retained as native entrypoints.

| Group | Registered command IDs |
| --- | --- |
| Host and window | `desktop_host_platform`, `desktop_show`, `desktop_hide`, `desktop_quit`, `desktop_tray_available`, `desktop_startup_enabled`, `desktop_set_startup`, `desktop_take_navigation` |
| Notification | `desktop_notify_approval`, `desktop_notification_preferences_get`, `desktop_notification_preferences_set` |
| Runtime and operations | `desktop_runtime_attachment_status`, `desktop_openai_state`, `desktop_connection_state`, `desktop_runtime_targets`, `desktop_runtime_switch`, `desktop_runtime_start`, `desktop_runtime_lifecycle`, `desktop_runtime_retry`, `desktop_runtime_invoke`, `desktop_operator_state`, `desktop_operation_catalog` |
| WebSurface | `desktop_surface_set_bounds`, `desktop_surface_reconcile_bounds`, `desktop_surface_geometry_snapshot` (read-only diagnostics), `desktop_surface_set_visible`, `desktop_surface_set_route_active`, `desktop_surface_set_appearance`, `desktop_surface_set_canvas_effect`, `desktop_surface_set_slash_prompts`, `desktop_surface_take_slash_prompt`, `desktop_surface_apply_slash_prompt`, `desktop_surface_set_color_scheme`, `desktop_surface_set_canvas_wallpaper`, `desktop_surface_focus` |
| Setup | `desktop_setup_inspect`, `desktop_setup_execute`, `desktop_setup_verify`, `desktop_onboarding_state`, `desktop_onboarding_save` |

Do not rename commands, JSON keys, error conventions or Go wire payloads when
splitting a facade. Use `internal/runtime/desktoptransport/testdata/client-conformance-v1.json`
as a cross-language protocol regression fixture. A source-code import reorganization
does not authorize a new runtime owner or different client transport.

## Current module ownership and root exceptions (2026-10-13)

The frontend source root is restricted to **entrypoints, global assets, a
compatibility facade, their colocated entrypoint test, and this architecture
guide**. Feature-specific tests and styles live under their owners.

| Source root item | Reason it remains at root |
| --- | --- |
| `index.html`, `main.tsx`, `app.tsx`, `app.test.tsx` | Native Desktop HTML/React entrypoint and its setup/route regression suite |
| `surface-probe.html`, `surface-probe.ts`, `surface-probe.css` | Native WebSurface keyboard/drag/IME probe entrypoint loaded directly by Vite/Tauri |
| `index.css` | Global Tailwind/theme entry stylesheet shared by the native Desktop entrypoint |
| `native.ts` | Compatibility re-export facade; typed implementations and tests live in `native/` |
| `README.md` | This ownership document |

The Desktop shell stylesheet lives in `shell/shell.css` (imported by
`main.tsx`). Runtime transport, shell, notification toast, recovery and
transfer adapters and their tests live in `runtime/`, **not** at source root.
Native IPC compatibility and WebSurface route-gating tests live under `native/`;
native Canvas bootstrap tests live under `presentation/`. Keep probe paths
stable: `../vite.config.ts` explicitly includes `surface-probe.html`, while
the standalone Mini App is built via `../vite.mini-app.config.ts`.

`operator/` separates Go-owned Agents, Approvals, Activity, Runtime and
Catalog into feature state/controllers and small views; `home/`,
`workspace-management/` and `setup/` own their corresponding UI and tests.
`presentation/appearance-{general,wallpaper,effects}.tsx` share a single
provider; `effect-catalog.ts` defines the effect types, `effect-registry.ts`
owns **literal** lazy imports and `canvas-effect-renderer.tsx` owns the
suspense/error fallback. `mini-app/` owns its signed Telegram session,
WebSocket feed lifecycle, selector/filter state, inspectors and views; it uses
the dedicated `api.ts`, `stream.ts`, `telegram.ts` rather than Desktop
native/Tauri IPC.

### Canvas renderer ownership

The live Canvas effect registry imports the upstream WebGL and WebGPU variants
from `components/ui/canvas-ui/`; those source files are intentionally not
split or rewritten as a shader cleanup. Three unreferenced and diverged
`components/canvasui/{AsciiObject,AsciiSweep,Glass}.tsx` copies were removed
after verifying there were no static, dynamic or cross-repository consumers.
Do **not** treat same-named WebGL/WebGPU implementations as interchangeable;
the renderer registry and capability fallbacks choose each variant explicitly.
The three active WebGL/WebGPU effect pairs share only
`components/ui/canvas-ui/lifecycle.ts`'s idempotent instance disposal;
their observers, render loops, resource ownership and GPU state remain local.
Canvas/graphics tests and the full Vite bundles must pass before introducing
further renderer sharing.

### Verification scope

The baseline matrix below records the 2026-10-11 audit, **not** the current
test result. Current validation includes `pnpm typecheck`, `pnpm lint`,
`pnpm test`, `pnpm build` and `pnpm build:mini-app` from `desktop/`, plus
Go Telegram transport/security tests and real Windows WebView+WSL smoke when
native geometry/focus must be certified. Frontend unit tests and a Linux
build cannot establish real WebView2 GPU/device correctness.

## Baseline source inventory (2026-10-11, main `7920ee86`)

Includes `.ts`, `.tsx`, `.css`, `.rs` under `desktop/src` and
`desktop/src-tauri/src`; excludes dependency, build and generated output
directories. Line counts are physical file lines, not semantic complexity.

| Extension | Files | Approximate lines |
| --- | ---: | ---: |
| TSX | 343 | 153,600 |
| TS | 104 | 19,424 |
| Rust | 21 | 13,544 |
| CSS | 4 | 1,392 |
| **Total** | **472** | **187,960** |

Among non-test, non-generated and non-Canvas-renderer files: **124** have at
least 200 lines, **46** at least 400, **23** at least 600, **16** at least
800, **11** at least 1,000, and **6** at least 1,500. These thresholds are
diagnostic only. Large generated DTOs, demo preset tables, third-party/shadcn
primitives and tightly coupled WebGPU/WebGL renderers must **not** be split on
line count alone. Rust files also contain sizable inline `#[cfg(test)]` suites.

The TypeScript static local import/export graph covers 447 files and 868 resolved
local edges (excluding CSS, JSON and other non-TS assets). Notable incoming edge
counts: `components/ui/button.tsx` 55, `native.ts` 48,
`lib/api-types.ts` 24. The largest regular Desktop composition points are
`shell/control-center.tsx`, `openai/workspace.tsx`,
`setup/wizard.tsx` and `operator/agents/index.tsx`.
`presentation/model.ts` and `default-presets.ts` had a reciprocal type
import at this baseline. Both now consume independent `effect-catalog.ts` types,
and the Canvas lazy module registry lives in `presentation/effect-registry.ts`.
These are refactoring hot spots, not proofs of current runtime defects.

Known existing extractions to reuse include `openai/openai-panel-layout.ts`,
`openai/openai-projection.ts`, `openai/openai-managed-surface-presentation.ts`,
`openai/native-surface-visibility.ts`, `presentation/state.tsx`,
`operator/activity/{records,stream-adapter}.ts`,
`setup/{client,model}.ts` and
`workspace-management/{client,model}.ts`.

## Current verification evidence

The [Desktop architecture and platform verification report](../ARCHITECTURE_ACCEPTANCE.md)
records the current automated contract matrix, measured runtime import graph,
and remaining Windows primary/child WebView2 acceptance requirements. The dated
baseline below is historical and must not be used as a current test result.

## Baseline test matrix

From `desktop/`:

| Command | Audit result |
| --- | --- |
| `npm run typecheck` | Pass |
| `npm run lint` | Pass, 0 errors, 2 hook warnings (OpenAI Workspace and Approvals) |
| `npm test` | **351/351 passing across 58 files** after aligning the stale Runtime action test with the current dropdown |
| `npm run build` | Pass; current main bundle has a non-fatal >500 kB chunk warning |
| `cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check` | Pass |
| `cargo check --manifest-path src-tauri/Cargo.toml` | Pass with 11 current unused-code warnings (primarily Windows-specific WebSurface logic on Linux) |

Before updating native or cross-language contracts, also run the relevant Rust
unit tests and Go Desktop protocol/transport tests with **isolated `CM_CONFIG_DIR`**.
Windows WebView2 + Windows/WSL surface parking, actual focus/IME, authenticated
primary/agent liveness and platform packaging require real host acceptance;
Linux `cargo check` or jsdom cannot certify them.

The Runtime operator test previously expected a standalone `Restart` button.
The production UI intentionally exposes the enabled `Restart runtime` action in
`More runtime actions`; the test now checks that actual menu contract without
changing production runtime behavior.
