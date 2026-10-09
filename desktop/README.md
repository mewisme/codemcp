# Desktop frontend package (`desktop/`)

Shared React frontend package for CodeMCP Desktop, Browser Admin, and Telegram Mini App. The three products share React, TypeScript, Tailwind CSS, shadcn/Base UI/Radix primitives, tests, and selected domain presentation code while keeping separate entrypoints, transports, shells, and build artifacts.

The default Vite target is CodeMCP Desktop. Browser Admin and Telegram Mini App are explicit secondary targets so Go builds can produce only the embedded web assets they require without Rust or Tauri.

## Requirements

Frontend-only workflows require:

- Node.js 24+
- pnpm 11+

Native Desktop development additionally requires Rust 1.90+ and the Tauri v2 platform prerequisites. Windows uses the installed WebView2 runtime; Linux requires WebKitGTK 4.1 development libraries; macOS requires Xcode command-line tools. Go build/test/run flows do not require Rust or Tauri.

## Install and checks

```bash
pnpm --dir desktop install --frozen-lockfile
pnpm --dir desktop test
pnpm --dir desktop lint
pnpm --dir desktop typecheck
```

## Development targets

```bash
pnpm --dir desktop dev
pnpm --dir desktop dev:desktop
pnpm --dir desktop dev:admin
pnpm --dir desktop dev:mini-app
```

`dev` and `dev:desktop` use the Desktop Vite target. Admin and Mini App development always select their explicit configs.

## Build targets

```bash
pnpm --dir desktop build
pnpm --dir desktop build:desktop
pnpm --dir desktop build:admin
pnpm --dir desktop build:mini-app
pnpm --dir desktop build:embedded
```

Artifact ownership:

- `build` / `build:desktop` → `desktop/dist/`, launcher-private Desktop web assets.
- `build:admin` → `internal/interface/web/dist/`, embedded by the Go Browser Admin.
- `build:mini-app` → `internal/telegram/mini-app-dist/`, embedded by the Go Telegram adapter.
- `build:embedded` → Admin + Mini App only. Canonical Go build/test/run/up/restart/serve flows use this target and do not require Rust/Tauri.

The Desktop artifact is never copied into a Go embed directory.

## Entry and config ownership

- `vite.config.ts` — default Desktop target rooted at `src/desktop/`.
- `vite.admin-web.config.ts` — Browser Admin target using `index.html`.
- `vite.mini-app.config.ts` — Telegram Mini App target using `mini-app.html`.
- `vite.shared.ts` — shared React/Tailwind/alias configuration.

The existing Admin source remains under `src/` until shared transport/view extraction is performed. The Mini App remains under `src/mini-app/`.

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

For native development on a Windows host with the checkout in WSL, run from Windows PowerShell:

```powershell
.\desktop\scripts\windows-dev.ps1
```

The script copies Desktop UI/Tauri source to `%LOCALAPPDATA%\CodeMCP\desktop-dev`, installs Windows dependencies on first run, and launches `pnpm native:dev` (Vite plus the real Tauri window). In development mode it detects the WSL distribution and Go project directory from the source UNC path and runs all WSL Desktop adapter commands via `go run . _desktop ...` from that Go source tree; it does not use, build, replace, or modify the installed release `cm` binary. Only the matching WSL development target is discovered, and the already running Go service is not restarted just to inspect it. Cargo build output and Node caches stay on the Windows filesystem rather than a WSL UNC share. Stop with Ctrl+C.

After the first launch, keep that PowerShell window running and synchronize WSL edits from **another** PowerShell window:

```powershell
.\desktop\scripts\windows-dev.ps1 -SyncOnly
```

`-SyncOnly` mirrors only `desktop/src/` (frontend and public assets) and `desktop/src-tauri/src/` (Rust code) into the existing Windows-local copy, including deleted/renamed files. Vite HMR updates the UI; `tauri dev` notices Rust source changes and rebuilds/relaunches the native app when required. It does **not** terminate or start the running dev supervisor, install dependencies, or restart the Go runtime. Source edits in WSL still require explicitly rerunning `-SyncOnly`; it is not a continuous sync watcher. Changes to `package.json`, lockfiles, Tauri configuration, Cargo manifests, or other files outside these two source directories still require restarting the launcher with a full sync. Pass `-WindowsWorkDir C:\path\to\dev` to either command to override the local copy destination (use the same path for both). Pass `-UseInstalledRuntime` on the initial launch to explicitly use production target discovery instead of `go run`. Windows Node.js, pnpm, Rust, WSL, and Tauri prerequisites are required for the initial launch; `-SyncOnly` requires only `robocopy.exe` and an initialized copy.

The main React shell receives only Tauri's minimal core event-listen permission for native navigation. Native child WebViews are not included in any capability and therefore receive no Tauri IPC access.

### Native tray, startup, and navigation

The Tauri launcher owns its window lifecycle independently of the managed Go runtime. When a system tray is available, closing the Desktop window hides it; **Quit Desktop** releases launcher-owned WebViews and exits only the launcher, leaving the runtime and managed agents running. **Stop runtime…** navigates to the canonical Runtime screen to review a separate Go-owned lifecycle action. On systems without a tray, closing the window exits Desktop normally instead of hiding the only accessible window.

The tray updates its selected runtime, other running runtime targets, active agents, and pending approvals from bounded Go-authoritative reads. If a runtime is disconnected, its counts are marked unavailable rather than fabricated. The Settings dashboard contains a reversible **Launch at sign-in** option managed through the operating system's launcher startup registration; enabling this option does not install, start, or stop the Go runtime.

The launcher accepts validated links such as `codemcp://desktop/approvals?workspace_id=ws_example&resource_id=req_example&target_id=target_example`, `codemcp://desktop/agents`, `codemcp://desktop/workspaces`, `codemcp://desktop/activity`, and `codemcp://desktop/setup` (the Settings setup dashboard). Target selection is verified through the native runtime authority before navigating to the resource. Cold-start links wait until runtime discovery completes; repeated delivery through both the native event and startup queue is ignored. On Windows and Linux, single-instance forwarding brings deep links opened in a second process back to the running native host. Development builds do **not** overwrite any installed `codemcp://` URI handler; production scheme registration is finalized by launcher packaging.

Go alone decides which native notifications to send. The launcher renders authenticated `notification.show` callbacks, rejects stale runtime sessions, and never executes approval or agent mutations from a notification payload. The tray's **Latest notification** item opens the last Go-provided resource destination when OS notification click activation is unavailable. Any approval decision still requires the canonical Go operation and UI confirmation.

On Windows, the native adapter uses Tauri child WebViews backed by WebView2. All OpenAI surfaces use one launcher-owned persistent WebView2 data directory, so login/session state can be shared and retained without exporting cookies or storage to React, Rust application logic, or Go. The deterministic native acceptance is:

```powershell
.\desktop\scripts\windows-webview-spike.ps1
```

It exercises three child WebViews, exact bounds and parent resize, native hide/show state, focus across all three surfaces, WebView2 key events and IME composition, Windows system-clipboard paste, shared session and persistent cookies, persistent browser storage across restart, navigation, JavaScript evaluation, and reserved-rectangle coexistence with the React shell. Windows UI Automation independently confirms that all three native child inputs remain exposed. The probe uses a temporary profile and reports only booleans/diagnostics; it does not export cookie values.

For a checkout stored inside WSL, build the Desktop Vite target from WSL first with `pnpm --dir desktop build:desktop`, then invoke the PowerShell acceptance from Windows. The acceptance intentionally avoids Windows `pnpm` on a WSL UNC path and places native Cargo output in the Windows temporary directory.

Linux and macOS keep the same Tauri shell/adapter boundary but must not advertise Windows WebView2 parity unless their native behavior is separately verified. Missing native WebSurface capabilities retain the Go Chromium/CDP fallback.

Full backend/frontend workflow, CI gates, and release notes: [docs/development.md](../docs/development.md).

## Adding shadcn components

```bash
pnpm --dir desktop dlx shadcn@latest add button
```

UI primitives live under `src/components/ui/`.
