# Desktop and Telegram Mini App frontends (`desktop/`)

Shared React, TypeScript, Tailwind CSS, and shadcn components for the native CodeMCP Desktop client and Telegram Mini App. Browser Admin is retired; Go embeds only the Mini App. Native Desktop and Mini App use distinct entrypoints, transports, and artifacts.

## Requirements

- Node.js 24+ and pnpm 11+ for frontend workflows.
- Native Desktop development requires Rust 1.90+ and Tauri v2 platform prerequisites. Windows uses WebView2, Linux requires WebKitGTK 4.1 development libraries, and macOS requires Xcode command-line tools.
- Go build/test/run flows do not require Rust or Tauri.

## Install and checks

```bash
pnpm --dir desktop install --frozen-lockfile
pnpm --dir desktop test
pnpm --dir desktop lint
pnpm --dir desktop typecheck
pnpm --dir desktop test:e2e
```

Playwright checks Telegram Mini App in mobile and desktop viewports.

## Development targets

```bash
pnpm --dir desktop dev
pnpm --dir desktop dev:desktop
pnpm --dir desktop dev:mini-app
```

The default Vite target is Desktop. Mini App uses its explicit Vite config.

## Build targets

```bash
pnpm --dir desktop build
pnpm --dir desktop build:desktop
pnpm --dir desktop build:mini-app
pnpm --dir desktop build:embedded
```

Artifact ownership:

- `build` / `build:desktop` → `desktop/dist/`, launcher-private Tauri web assets.
- `build:mini-app` / `build:embedded` → `internal/telegram/mini-app-dist/`, Go-embedded Telegram Mini App assets. `build:embedded` is the Go/release frontend prerequisite and never builds Desktop or Admin Web.
- `vite.config.ts` — native Desktop target rooted at `src/` (with the separate Telegram `mini-app/` entrypoint).
- `vite.mini-app.config.ts` — Telegram Mini App target using `mini-app.html`.
- `vite.shared.ts` — shared React/Tailwind/alias configuration.
- `src/lib/api-types.ts` — transport-neutral frontend DTOs for Desktop and Mini App.

The Desktop artifact is never copied into a Go embed directory.

For signed-in ChatGPT Web debugging, prefer the MCP `agent_webview_trace` tool on an active managed-agent tab. It uses the existing Desktop WebView2 userdata and does not open another browser. The independent C# harness at [`../tools/webview2-trace/README.md`](../tools/webview2-trace/README.md) is a fallback and has a separate profile/window lifecycle.

## Native Desktop shell

The Tauri v2 crate lives under `src-tauri/`. Rust owns only native window state and WebView hosting. Runtime state, setup, services, workspaces, agents, approvals, integrations, and ChatGPT automation remain Go-owned.

Desktop React chrome is shadcn-first and uses the shared `radix-nova` primitives, semantic CSS variables, Lucide icons, and light/dark/system theme. Custom CSS is kept to native WebView geometry and platform constraints rather than reimplementing shared controls.

```bash
pnpm --dir desktop native:info
pnpm --dir desktop native:dev
pnpm --dir desktop native:build
cargo fmt --manifest-path desktop/src-tauri/Cargo.toml -- --check
cargo clippy --manifest-path desktop/src-tauri/Cargo.toml --all-targets -- -D warnings
```

On Windows, the installed Desktop app uses its CodeMCP application identifier,
name, and bundled icon for OS notifications. Build the NSIS installer from a
Windows environment with `pnpm --dir desktop native:package:windows`, then
install and launch that package to verify Windows notification branding.
Tauri's notification plugin uses **Windows PowerShell** as the sender for
`tauri dev` builds; development notifications cannot be renamed through the
regular notification title or icon API. Desktop Settings → Notifications can
turn those OS toasts off independently of Shell and Telegram.

For native development with the checkout on a Windows drive, run from the repository root:

```bash
make desktop-dev
```

This runs `pnpm --dir desktop native:dev` (Vite HMR plus the real Tauri window; Rust changes rebuild and relaunch the window) with `CODEMCP_DESKTOP_NATIVE_DEV_ROOT` pointing at the checkout, so the Windows runtime is built from this Go source into `%LOCALAPPDATA%\codemcp\desktop-dev` and rebuilt when `.go` files change. It never uses or replaces an installed `cm`. Run `make bootstrap` once first. The checkout must be on a local drive-letter path (no UNC or `\\wsl$`). Without `make`: `$env:CODEMCP_DESKTOP_NATIVE_DEV_ROOT = (Get-Location).Path; pnpm --dir desktop native:dev`.

For native development on a Windows host with the checkout in WSL, run from Windows PowerShell:

```powershell
.\desktop\scripts\windows-dev.ps1 -Watch
```

The script copies Desktop UI/Tauri source to `%LOCALAPPDATA%\CodeMCP\desktop-dev`, installs Windows dependencies on first run, and launches `pnpm native:dev` (Vite plus the real Tauri window). **`-Watch` also starts a managed source-sync watcher**, so edits under `desktop/src/`, `desktop/src-tauri/src/`, `desktop/public/` and the Desktop Vite/TypeScript config files are automatically mirrored into the Windows-local copy. Vite performs frontend HMR or reloads updated config; Tauri rebuilds/relaunches when Rust source changes, without restarting the Go runtime. The watcher polls file names, sizes, and timestamps (including added, renamed, and removed files), with a short debounce, because Windows filesystem notifications across WSL UNC paths may be unreliable. Sync occurs only when changes are found; the watcher is stopped when `native:dev` exits. Its output is available at `%LOCALAPPDATA%\CodeMCP\desktop-dev\windows-dev-watch.log`. Omit `-Watch` to retain the original non-watching launcher behavior.

**Experimental Canvas UI support (dev only):** The launcher additionally passes `--enable-features=CanvasDrawElement` through `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` when starting Tauri. This is needed for the full live-DOM distortion in Canvas UI effects such as Displacement, Bend, Cloth and Blaze. The WebView2 runtime may still block this experimental Chromium API; check the `HTML capture` capability indicator in Desktop Appearance. The flag is not enabled in packaged/release builds. To opt out, use `-NoCanvasCapture`; `-SyncOnly -Watch` cannot modify flags in an already running WebView process, so restart the launcher to apply this setting. Existing WebView2 flags are preserved and restored after the script exits.

In development mode it detects the WSL distribution and Go project directory from the source UNC path and runs all WSL Desktop adapter commands via `go run . _desktop ...` from that Go source tree; it does not use, build, replace, or modify the installed release `cm` binary. Only the matching WSL development target is discovered, and the already running Go service is not restarted just to inspect it. Cargo build output and Node caches stay on the Windows filesystem rather than a WSL UNC share. Stop with Ctrl+C.

If dev is already running **without** `-Watch`, attach a foreground source watcher from another PowerShell window without restarting Tauri:

```powershell
.\desktop\scripts\windows-dev.ps1 -SyncOnly -Watch
```

`-SyncOnly` without `-Watch` remains a one-time sync. Neither sync-only mode stops or starts Tauri, installs dependencies, or restarts the Go runtime. You can tune polling with `-WatchIntervalMilliseconds 1500` (default: 1000). The initial launcher and each source sync mirror deleted/renamed files, including obsolete files under the former `src/desktop/` location, while preserving excluded dependency/build caches. `vite.config.ts`, `vite.shared.ts` and root TypeScript config files are watched; changes to `package.json`, lockfiles, Tauri configuration, Cargo manifests or other non-watched files still require restarting the launcher with a full sync. Pass `-WindowsWorkDir C:\path\to\dev` to either command to override the local copy destination (use the same path for both). Pass `-UseInstalledRuntime` on the initial launch to explicitly use production target discovery instead of `go run`. Windows Node.js, pnpm, Rust, WSL, and Tauri prerequisites are required for the initial launch; `-SyncOnly` requires only `robocopy.exe` and an initialized copy.

The main React shell receives only Tauri's minimal core event-listen permission for native navigation. Native child WebViews are not included in any capability and therefore receive no Tauri IPC access.

### Native tray, startup, and navigation

The Tauri launcher owns its window lifecycle independently of the managed Go runtime. When a system tray is available, closing the Desktop window hides it; **Quit Desktop** releases launcher-owned WebViews and exits only the launcher, leaving the runtime and managed agents running. **Stop runtime…** navigates to the canonical Runtime screen to review a separate Go-owned lifecycle action. On systems without a tray, closing the window exits Desktop normally instead of hiding the only accessible window.

The tray updates its selected runtime, other running runtime targets, active agents, and pending approvals from bounded Go-authoritative reads. If a runtime is disconnected, its counts are marked unavailable rather than fabricated. The Settings dashboard contains a reversible **Launch at sign-in** option managed through the operating system's launcher startup registration; enabling this option does not install, start, or stop the Go runtime.

The launcher accepts validated links such as `codemcp://desktop/approvals?workspace_id=ws_example&resource_id=req_example&target_id=target_example`, `codemcp://desktop/agents`, `codemcp://desktop/workspaces`, `codemcp://desktop/activity`, and `codemcp://desktop/setup` (the Settings setup dashboard). Target selection is verified through the native runtime authority before navigating to the resource. Cold-start links wait until runtime discovery completes; repeated delivery through both the native event and startup queue is ignored. On Windows and Linux, single-instance forwarding brings deep links opened in a second process back to the running native host. Development builds do **not** overwrite any installed `codemcp://` URI handler; production scheme registration is finalized by launcher packaging.

Go alone decides which native notifications to send. The launcher renders authenticated `notification.show` callbacks, rejects stale runtime sessions, and never executes approval or agent mutations from a notification payload. The tray's **Latest notification** item opens the last Go-provided resource destination when OS notification click activation is unavailable. Any approval decision still requires the canonical Go operation and UI confirmation.

On Windows, the native adapter uses Tauri child WebViews backed by WebView2. All OpenAI surfaces use one launcher-owned persistent WebView2 data directory, so login/session state can be shared and retained without exporting cookies or storage to React, Rust application logic, or Go.

To verify **live primary and active managed-agent WebView2 instances** in an already running, signed-in Desktop, invoke this script from Windows PowerShell (the Desktop developer window must be running, with both panes visible):

```powershell
.\desktop\scripts\windows-webview-acceptance.ps1 -SnapshotOnly
.\desktop\scripts\windows-webview-acceptance.ps1 -AutoSmoke
.\desktop\scripts\windows-webview-acceptance.ps1
```

The first command checks native pane geometry without navigating, focusing or typing into ChatGPT. It fails when fewer than two native panes are **presented inside the Desktop window**, even if a parked child controller is still alive. `-AutoSmoke` verifies route park/restore, owner resize, stable native HWND, primary/child composer focus, and **live document continuity** by comparing UI Automation document identities and enabled composers before/after navigation and resize. It fails if login buttons appear or a document is replaced. The script handles maximized windows by restoring before the resize exercise and re-maximizing afterward. No conversation text, draft, URL or credentials are read or written. The interactive command remains available for optional message-level responsiveness checks that structural acceptance cannot prove. IME composition is not a Phase 6 acceptance requirement. Take diagnostic screenshots of the *CodeMCP Desktop window only*, not the entire multi-monitor desktop.

Linux and macOS keep the same Tauri shell/adapter boundary but must not advertise Windows WebView2 parity unless their native behavior is separately verified. Missing native WebSurface capabilities retain the Go Chromium/CDP fallback.

Full backend/frontend workflow, CI gates, and release notes: [docs/development.md](../docs/development.md).

## Adding shadcn components

```bash
pnpm --dir desktop dlx shadcn@latest add button
```

UI primitives live under `src/components/ui/`.
