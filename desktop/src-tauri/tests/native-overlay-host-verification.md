# Native Tauri overlay host verification (Windows)

## Architecture

- `src/native/overlay.rs` prepares a single trusted, owner-attached `native-overlay` WebviewWindow. Its local entrypoint is `desktop/public/overlay.html`, which is packaged as `desktop/dist/overlay.html`. The Tauri window and its WebView share the `native-overlay` label.
- `WebviewWindowBuilder::owner_raw(main.hwnd())` establishes a real Win32 owner relationship. The window is transparent, undecorated, initially hidden at 1×1, excluded from the taskbar, never globally always-on-top, and only prepared when explicitly requested.
- A dedicated app-local WebView2 data directory (`webviews/native-overlay`) separates this inert UI from authenticated primary and managed-agent profiles. Navigation is limited to the bundled `overlay.html` or the exact configured debug dev origin.
- Only `shell` is listed in the `main-shell` Tauri capability. The overlay WebView does not inherit privileged IPC; it contains no scripts, remote content, approval state or credentials.
- The host exposes `desktop_overlay_host_status`, `desktop_overlay_host_prepare` and `desktop_overlay_host_dispose` to the trusted shell. A mutex serializes lifecycle mutations. A pending-destruction flag makes `prepare` reject a still-registered doomed window instead of returning it as ready; Tauri unregisters destroyed native windows asynchronously on its event loop.
- Explicit Quit and destruction of the main window dispose the overlay. Unsupported platforms reject preparation; no existing WebSurface visibility/fallback behavior was removed.

## Reproducible Windows smoke test

Run from a Windows/WSL checkout using the Windows MSVC Rust toolchain (Windows-local target directory is necessary when sources live on WSL UNC shares):

```powershell
$env:CARGO_INCREMENTAL = "0"
$env:CARGO_TARGET_DIR = Join-Path $env:TEMP "codemcp-overlay-windows-target"
cargo run --manifest-path "\\wsl.localhost\Ubuntu-24.04\home\mew\projects\mcp\chatgpt-mcp\desktop\src-tauri\Cargo.toml" --example native_overlay_smoke --features custom-protocol
```

The example starts a separate, temporary Tauri main window with no CodeMCP runtime, account or profile operations. Its worker waits for the native event loop, then verifies:

1. An actual WRY/WebView2 overlay is created with the expected Tauri window and WebView labels.
2. The window is hidden and has the main window as its Win32 owner (`GetWindow(..., GW_OWNER)`).
3. Two prepares reuse the same HWND.
4. Dispose immediately marks the overlay unavailable; prepare cannot reuse it while destruction is pending.
5. The event loop unregisters the disposed window; the overlay can be recreated and disposed again.
6. The program exits with code 0 and emits `%TEMP%/codemcp-overlay-host-smoke.json` containing `ok=true`, `prepared=true`, `owned=true`, `hidden=true`, `reused=true`, `disposed=true`, and `recreated=true`.

The native Windows smoke test completed **three successive runs** with exit code 0 and all seven result fields true. Focused overlay unit tests passed **3/3 on Linux and 3/3 on Windows**; Desktop TypeScript typecheck and frontend build also passed. The Windows app launcher running before the test was not stopped or modified.

## Owner client geometry and display synchronization

- `src/native/overlay_geometry.rs` derives the overlay rectangle exclusively from Tauri's `owner.inner_position()` and `owner.inner_size()`, both **screen-space physical pixels**. It does not reapply `scale_factor`, which would double-scale the window on HiDPI monitors. Signed screen coordinates preserve monitors to the left/above the primary display.
- Main-window `Moved`, `Resized`, `ScaleFactorChanged`, `Focused` and `CloseRequested` events enqueue native bounds synchronization. A single worker coalesces bursts at approximately 16 ms intervals, serializes native geometry writes, and re-reads the current owner rectangle so stale intermediate events cannot overwrite final bounds.
- The explicit show/tray-close lifecycle also requests synchronization. Hidden or minimized owners suspend the overlay; the overlay is **not automatically shown** by geometry synchronization. An unavailable/destroyed owner or zero-sized client area is never treated as a drawable region.
- An isolated Windows smoke-test registers actual Tauri native window callbacks and observes overlay bounds **without directly invoking the geometry setter** in its wait loop. Verified move/resize, maximize/unmaximize, fullscreen enter/exit, minimize/restore, hide/show, 24 rapid move/resize pairs and position/bounds after visiting both available display monitors. Three successive native test runs completed with matching bounds.
- The test host reported two monitors with effective Tauri scale factors `[1.0, 1.0]`. Unit tests also cover signed negative monitor coordinates, hidden/minimized/zero-size owners and physical bounds corresponding to a hypothetical 150% display. Real switching between **different** monitor scale factors remains unverified; the design relies on Tauri's native physical-coordinate contracts and the ScaleFactorChanged event.

## Native input regions, keyboard focus and accessible WebView content

- `src/native/overlay_input.rs` owns bounded native hit-test regions. It validates a maximum of 64 physical-pixel rectangles, rejects empty/overflow regions, clips to the current overlay client area, and applies their union through Win32 `CreateRectRgn` / `CombineRgn` / `SetWindowRgn`. A modal uses the full client region; passthrough uses an empty region. The geometry controller reapplies the mask when native bounds change.
- Ordered presentation layers can be combined into a single mask: multiple interactive popovers form a union, gaps remain click-through, and any modal supersedes them. The Rust module does not duplicate React's future presentation stack.
- The focus controller captures the original child HWND when Windows makes it available. It also accepts a validated explicit source WebView label attached to the `main` window, allowing deterministic WebView2 focus restoration when Chromium does not expose its focused HWND through `GetGUIThreadInfo`. Labels for the overlay itself or unrelated/missing windows are rejected.
- A background overlay uses `ShowWindow(SW_SHOWNOACTIVATE)` because Tauri `Window::show` may activate an owned popup even when `.focused(false)` was specified. Only when CodeMCP is foreground does overlay activation transfer keyboard focus; dismissing it does not refocus CodeMCP if the user has switched to a different app. The implementation does not install global keyboard/mouse hooks or alter any authenticated WebView profile.
- The isolated native Windows smoke-test now includes an actual underlying child WebView2 plus the overlay WebView2. Native `WindowFromPoint` checks prove one interactive rectangle, two separate nested rectangles with a gap, full modal interception, and full passthrough to the underlying child WebView2 HWND. A separate native witness window verifies that displaying the overlay in the background does not steal focus.
- Using WebView2 DevTools Protocol against only the isolated smoke WebViews, the test exercises browser Tab navigation, Escape key delivery and Unicode text insertion (`Tiếng Việt`). `Accessibility.getFullAXTree` confirms an accessible button with an explicit ARIA name. After dismissing the overlay, the original child WebView's `document.hasFocus()` returns true. These smoke calls do not interact with any signed-in ChatGPT WebView.

**Limitations:** CDP key injection and accessibility-tree inspection establish WebView2 behavior but do not replace a physical-keyboard IME composition test or screen-reader testing with Narrator. Actual drag/drop and wheel gestures routed across overlay gaps are not yet exercised by native input injection; the window-region hit-test defines their OS-level target, and later UI integration must confirm event handling. The native overlay is now used for global approval and dialog surfaces, with the existing shell fallback retained.

## Windows startup failure diagnosis and resolution

- Initial smoke executable exited with NTSTATUS `0xC0000139` before entering Rust main. `tests/native-overlay-import-check.ps1` identified missing `comctl32.dll!TaskDialogIndirect`. Cargo examples did not inherit Tauri's Common Controls v6 application manifest, so the Windows loader bound to Common Controls v5.
- `build.rs` now embeds `tests/native-overlay-smoke.exe.manifest` **only for Cargo examples**, writing the source manifest to Windows-local `OUT_DIR` before linking because `mt.exe` cannot consume the WSL UNC source path.
- With the loader fixed, `WindowBuilder + add_child` produced WebView2 `0x8007139F`; replacing it with Tauri's `WebviewWindowBuilder` and giving the overlay a dedicated WebView2 data directory resolved initialization.
- Smoke callbacks initially attempted disposal and recreation entirely inside `setup`, before the native event loop processed `Destroyed`. The final smoke runs from a background worker after the event loop starts, verifies pending-disposal safety, and waits for actual Tauri unregistration before recreating.

## Trusted React overlay presentation bridge

- Vite builds a separate local `src/desktop/overlay.html` entry alongside Desktop. It mounts React and the existing shadcn/Radix Dialog, Command, Popover and DropdownMenu primitives with the shared semantic CSS. The former inert public asset was removed to avoid output-path collisions. CSP limits scripts/assets to the local application origin; the overlay keeps a transparent native background.
- `native-overlay-model.ts` provides a bounded descriptor registry for dialog, command, popover and menu surfaces. It holds callback functions in the trusted Desktop shell only, maintains ordered stack identity and monotonic revision per session, rejects duplicate IDs and malformed options/anchors, and fences stale or foreign actions.
- `native-overlay-provider.tsx` mounts under Desktop's existing presentation provider, creates the native host only when a registry consumer needs it, listens for overlay-ready and action events before preparation, and serializes publishing/dismissing snapshots. The shell transfers resolved light/dark, Standard/Canvas surface translucency/blur and reduced-motion state; overlays do not read authenticated WebView profiles or Go approval data.
- Rust `overlay_bridge.rs` validates kind, lengths, cardinality, theme and session/revision, caps serialized frames at 32 KiB, checks the invoking WebView's owner/label, and serializes the frame into the native WebView using Tauri's local WebView evaluation. The overlay can invoke only presentation-related ready/region/action commands, which independently validate its `native-overlay` label. All actions are returned to the trusted `shell` event listener as IDs; no approval resolution, runtime operation, shell command or arbitrary callback executes in the overlay.
- Modal or command stacks receive full-window native hit capture. Popover and menu stacks start pass-through, then the React renderer measures actual Radix portal content bounds, converts logical CSS pixels to physical pixels and updates Win32 regions. The existing input controller enforces bounded regions and serializes changes with geometry resize updates.
- The Window/WRY hide path did not reliably remove `WS_VISIBLE` for the owner-attached transparent WebviewWindow even after `Window::hide` returned successfully. Windows `ShowWindow(SW_HIDE)` after focus restoration fixed the native visibility state. The native smoke tests wait for real HWND state and verify the overlay stays hidden on dismiss.
- The isolated Windows executable runs the actual packaged React entry in WebView2, confirms ready event delivery through Tauri IPC, shadcn dialog presentation, dark/Canvas/reduced-motion appearance, browser click on the button and typed action event delivery back to shell. It also renders command, popover and menu with Standard/light styling, confirms the native hit region covers real anchored popup bounds, denies shell-only calls from the overlay and overlay-only actions from the shell, and retains all prior lifecycle/geometry/keyboard/focus tests. This is not a mock-only assertion.

## Runtime-bound approval and global dialog presentation

- The global approval controller still owns canonical Go request polling, target/run/generation binding, decision guards, expiry, pending-queue transitions and resolution; the native surface receives only bounded request ID, tool/workspace/source, deadline, generic error status and presentation action IDs. Raw arguments, executable commands and backend errors never enter the isolated overlay payload. The native approval offers an explicit Review full details action into the canonical Approvals page with the exact workspace/request ID, rather than duplicating sensitive JSON arguments outside the trusted shell.
- The native renderer uses shadcn Dialog, Badge and Request/Context Tabs with a one-second countdown and disables approve/deny after expiry. Decisions return through the shell registry and existing `resolveOperatorRequest`, maintaining Go authorization and request/target/run/generation fencing. Native registry identities change on request/runtime switch to reject stale actions even when the same request ID reappears.
- The global Command Palette uses the same command presentation registry and routes selected IDs in the Desktop shell. Simple global confirmation dialogs for quitting Desktop, cancelling an agent and managing runtime lifecycle use a common native-first confirmation component; their application and Go actions remain owned by their original shell components.
- The shell checks native availability, waits for a per-surface publish acknowledgment, and keeps authenticated native WebView2 children visible during normal overlay startup and presentation. If the platform is unsupported, native IPC fails or startup stalls, the original shadcn ResponsiveDialog/AlertDialog/CommandDialog remains functional, including full approval JSON in the trusted shell. Failed native presentations are dismissed before returning to the fallback, and native focus is restored only under Win32 foreground safety rules.
- Contract/UI tests exercise sensitive-payload isolation, full-review navigation, exact Go decision binding, stale event rejection, unsupported-native fallback, Command/global confirmation IDs, and existing approval/Workspace behavior. The isolated Windows WebView2 smoke verifies rendered approval tabs/countdown, native action event round-trip, pointer hit regions, focus, lifecycle and command/menu presentation. This is native WebView2 evidence, not a claim that a signed-in ChatGPT session has been fully tested.

**Remaining integration:** Page-local menus and appearance popovers still need native migration; complex page-specific forms remain in the trusted shell. Live signed-in primary/agent WebView2 acceptance, OS IME and Narrator, cross-monitor DPI and platform fallback validation remain outstanding.


## Boundaries

This is a native lifecycle, geometry, input/focus and global-dialog presentation substrate with a live React WebView2 implementation. Full product acceptance additionally requires page-local overlays, unsupported-host recovery testing, and validation over authenticated ChatGPT primary/agent WebViews. Current native smoke runs in an isolated application window and does not prove other operating systems.

## Live child WebView2 geometry reconciliation

- Desktop's primary native presenter continues to measure its React surface every paint, but also checks the **actual** WebView2 controller geometry every 2.5 seconds while the primary is shown. The Rust adapter reads the native bounds in physical pixels, converts the React logical rectangle using the current owner DPI scale, and only repairs a mismatch greater than two device pixels. The 6-second visibility reassertion remains, serialized with reconciliation and ordinary move/resize requests.
- Placement uses a single Tauri `set_bounds(Rect)` for both position and size, instead of two separate operations. The reconciliation path holds the same native placement mutex and explicitly skips parked/background surfaces, so a watchdog never exposes an agent browser that should remain offscreen. Errors cause a bounded reapplication of normal bounds and visibility without WebView recreation or navigation.
- Rust unit tests cover unchanged geometry, subpixel rounding, stale small rectangles, 150% DPI conversion, negative parking coordinates, and native presentation state. The Windows isolated Tauri/WebView2 smoke additionally creates an actual child, measures its physical bounds, deliberately shrinks its controller, verifies the repair, verifies an unchanged controller is not redundantly resized, then parks it and verifies no reconciliation brings it onscreen. No signed-in ChatGPT WebView is accessed by this smoke.

## Approval renderer acknowledgment and route presentation guard

- A native `present` IPC success means only that the frame was queued for JavaScript evaluation. The bundled React renderer now waits for its real Radix dialog/popover content to have nonempty bounds, calls a local-only `desktop_overlay_host_rendered` command, and lets Rust validate the current session/revision/surface IDs and native Win32 `IsWindowVisible` before emitting a render acknowledgment to the trusted shell. The shell suppresses the full Approval fallback only after that acknowledgment. If it never arrives, a bounded timer dismisses the native window and returns to the original, complete request review. Reusing an already-prepared native overlay replays the ready event when the shell reloads.
- The active shell route owns an independent native presentation gate. When the route is not OpenAI Workspace, the Rust adapter parks all managed WebView2 controllers offscreen, and any late `set_visible(true)` remains parked under the same placement mutex. Returning to OpenAI restores requested presentations without discarding the existing authenticated browser session. Native tests cover changing route while a controller is displayed and late stale show requests.
- Windows smoke-test runs now use an isolated, per-process Tauri app identifier, giving the bundled overlay and test child their own WebView2 user-data directories. They do not share the live Desktop overlay profile; a profile lock in a running signed-in Desktop must not fail the smoke or affect Desktop operation. The Windows smoke verifies the real React render acknowledgment and native route fence; UI tests cover missing-renderer fallback and read-only pending approval detection during a temporarily unbound runtime session.
