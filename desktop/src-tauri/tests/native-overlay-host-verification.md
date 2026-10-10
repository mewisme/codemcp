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

## Windows startup failure diagnosis and resolution

- Initial smoke executable exited with NTSTATUS `0xC0000139` before entering Rust main. `tests/native-overlay-import-check.ps1` identified missing `comctl32.dll!TaskDialogIndirect`. Cargo examples did not inherit Tauri's Common Controls v6 application manifest, so the Windows loader bound to Common Controls v5.
- `build.rs` now embeds `tests/native-overlay-smoke.exe.manifest` **only for Cargo examples**, writing the source manifest to Windows-local `OUT_DIR` before linking because `mt.exe` cannot consume the WSL UNC source path.
- With the loader fixed, `WindowBuilder + add_child` produced WebView2 `0x8007139F`; replacing it with Tauri's `WebviewWindowBuilder` and giving the overlay a dedicated WebView2 data directory resolved initialization.
- Smoke callbacks initially attempted disposal and recreation entirely inside `setup`, before the native event loop processed `Destroyed`. The final smoke runs from a background worker after the event loop starts, verifies pending-disposal safety, and waits for actual Tauri unregistration before recreating.

## Boundaries

This is a lifecycle and ownership proof, not an interactive overlay product. The Tauri overlay remains hidden until its client bounds, synchronization, pointer click-through regions, focus/IME routing and React content are supported. The earlier owned Win32 HUD/hit-test probe establishes viability above separate live WebView2 HWNDs, but this smoke does not yet demonstrate *visible, interactive Tauri overlay UI* above an authenticated child WebView2 or behavior on other operating systems.
