# Windows native overlay layering — Phase 1 evidence

## Scope

Validate whether a separate, main-window-owned native overlay can cover both CodeMCP's shell WebView and separately hosted WebView2 content without hiding those WebViews. This is a **Windows native feasibility test**, not the production compositor or completed React overlay bridge.

## Procedure

Run CodeMCP Desktop for Windows with its OpenAI Workspace WebView visible, then execute from WSL (PowerShell is native Windows):

```sh
powershell.exe -NoProfile -ExecutionPolicy Bypass -STA -File desktop/src-tauri/tests/native-overlay-layering-probe.ps1
```

The probe enumerates visible child HWND classes and rectangles, creates an owned borderless WinForms native window with `TopMost=false` and partial opacity, tests `WindowFromPoint` in shell and native WebView2 coordinates, temporarily adds `WS_EX_TRANSPARENT` to prove native hit-test passthrough, removes it, closes the probe and re-checks the same underlying HWNDs and foreground window. It does **not** mutate CodeMCP runtime state or navigate, recreate, hide, or log out of WebView2. Failure returns a nonzero exit code. The disposable report is in the current Windows user's `%TEMP%/codemcp-native-overlay-probe.json` by default.

## Observed host results (2026-10-09)

- Windows desktop running through WSL2 host (`MewPC`), `codemcp-desktop` process found with main HWND `790610`, measured native owner rectangle `(-8,40)–(3448,1448)`.
- Visible child hierarchy includes two `WRY_WEBVIEW` hosts, both with `Chrome_RenderWidgetHostHWND` and rendering windows. The shell hit-test resolved to HWND `11668678`; independent child native WebView hit-test resolved to HWND `460818`.
- Owned, partly opaque native overlay was the top hit target for **both** shell and native child region (`owned_above=true`, `over_child=true`) without `TopMost`.
- Switching the overlay to `WS_EX_TRANSPARENT` routed both hit tests to the original WebView HWNDs (`click_through=true`), even while the overlay window still existed.
- Closing the overlay returned both hit targets to their exact original HWND values; owner foreground was restored (`foreground_before=790610`, `foreground_after=790610`). No `hide`, `show`, navigation or session reload was invoked.
- Regression probe executed successfully with both points and foreground checks.

## Phase 2 design decision and limitations

**Go:** Use a main-window-owned, non-global-topmost native overlay (rather than React z-index) as the foundation. Rust/Tauri must implement real hosted native overlay lifecycle; WinForms here is only a Win32 ordering/hit-testing reference and is not shipped in CodeMCP.

- The probe demonstrates whole-window `WS_EX_TRANSPARENT` input passthrough, **not** production per-rectangle selective hit testing. The latter, keyboard/IME focus trapping, click-through boundaries, and accessibility must be addressed in Phase 4.
- A successful native top-layer probe is not proof that a transparent **Tauri WebView2** can render correctly with WebGPU/Canvas, locale and native focus across monitors. Phase 2 must verify real overlay UI with the chosen Tauri-hosted surface, and Phase 3 must prove DPI, ownership, geometry and lifecycle.
- This specific observation is from a single active Windows desktop and viewport. Do not claim macOS, Linux, mixed-DPI, full-screen or subagent fanout overlap acceptance from it; later phases own those matrices.
- Unsupported or unavailable overlay capability must retain the pre-existing temporary-hide/reveal fallback until full migration/acceptance.
