# Desktop architecture and platform verification

Verification date: **2026-10-13**. This report covers Desktop React, Tauri Rust, Go Desktop contracts, the independently deployed Telegram Mini App, and a live Windows WebView2 snapshot.

**Status: source and automated contract verification passed; interactive Windows primary/child acceptance is incomplete.** Do not infer complete native platform acceptance from unit tests, a Linux build, or a single live WebView2 snapshot.

## Verified source boundaries

`pnpm audit:architecture` is a repeatable source ownership and dependency graph check implemented at `scripts/audit-source-architecture.mjs`.

| Measured item | Result |
| --- | ---: |
| JS/TS/TSX source modules | 573 |
| Approximate physical source lines | 178,640 |
| Resolved local runtime imports | 1,119 |
| Literal dynamic/lazy runtime imports | 62 |
| Runtime import cycles | 0 |
| Undocumented root files | 0 |
| Legacy duplicate `components/canvasui/` files | 0 |

The audit enforces the documented `src/` root whitelist, resolves local imports, rejects runtime import cycles, checks that Telegram source does not depend directly on Desktop native IPC/runtime/shell or the retired Browser Admin client, checks that root `native.ts` is only a compatibility re-export facade, and verifies the single Rust `DesktopSurfaceHost` registry declaration.

One runtime import cycle was detected and eliminated: `operator/activity/index.tsx` re-exported `route.tsx` while the route imported the page. The shell now lazily imports `operator/activity/route.tsx` directly, and the Activity route test imports its actual owner.

The rest of the ownership inventory and the required root exceptions are documented in [src/README.md](src/README.md). There is one presentation provider and one native WebSurface host by architecture; the source graph confirms no local runtime import cycles, not a formal proof of every dynamic runtime state transition.

## Automated validation

Run from `desktop/`, unless otherwise noted.

| Command | Result |
| --- | --- |
| `pnpm audit:architecture` | Passed, 0 import cycles |
| `pnpm typecheck` | Passed |
| `pnpm lint` | Passed; 0 errors, 1 pre-existing OpenAI appearance hook warning |
| `pnpm test` | **470/470 passed**, 81/81 files |
| `pnpm build` | Passed; Desktop and native surface-probe HTML plus lazy WebGL/WebGPU modules emitted; existing large main-chunk warning |
| `pnpm build:mini-app` | Passed; independent Telegram bundle emitted to Go embed location |
| `cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check` | Passed |
| `cargo check --manifest-path src-tauri/Cargo.toml` | Passed; 1 unused/dead code warning |
| `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets` | Passed, with existing warnings |
| `cargo test --manifest-path src-tauri/Cargo.toml` | **100 tests passed** |
| `go test ./internal/runtime/desktopprotocol/... ./internal/runtime/desktoptransport/... ./internal/approval/... ./internal/agent/... ./internal/telegram/...` | Passed in an isolated temporary `CM_CONFIG_DIR` |

Clippy under stricter `-D warnings` is **not** clean: existing style/dead-code findings include manual `is_multiple_of`, `items_after_test_module`, default initializer reassignment and constant assertions. The ordinary Clippy command succeeds; strict warning-free Clippy is not claimed.

The four historical `app.test.tsx` failures were stale Command Palette assertions following the Command Center redesign. Tests now assert the actual search placeholder and dialog accessible name. No Command Center behavior was changed to make the tests pass.

## Windows WebView2 snapshot — partial evidence

A running Windows `codemcp-desktop` process with a real main window was detected from WSL. The existing acceptance script ran using Windows PowerShell in read-only `-SnapshotOnly` mode.

- The Desktop shell WebView was present.
- **One native WebView2 surface was attached and presented** (primary).
- **No second native child-agent surface was attached or presented.**
- Snapshot mode therefore returned **exit code 2**, deliberately indicating that the prerequisite for primary/child acceptance was not met.

This is real Windows UI Automation evidence of a single primary WebView, **not** a pass for dual-WebView geometry, preserved authentication, session continuity, parking, keyboard/IME focus, or an approval dialog over the native surface.

### Remaining interactive acceptance

1. With a signed-in primary and active managed-agent child both visible, rerun `scripts/windows-webview-acceptance.ps1 -SnapshotOnly` on Windows. Require two presented native surfaces, distinct handles and valid geometry.
2. Run `scripts/windows-webview-acceptance.ps1 -AutoSmoke` on the actual Windows desktop when it is safe to navigate/resize the running app. Require park/restore, stable child controllers and signed-in document IDs, window resize/restore and both composers retaining focus.
3. Exercise actual IME composition and paste/focus in primary and child, and confirm approval dialog/native parking acknowledgment, denial/allow routing, expiry and tab sequencing. Record results separately; existing UI Automation smoke alone does not prove IME or approval behavior.
4. Preserve evidence without copying ChatGPT messages, cookies, session secrets, drafts or private URLs.

These steps require an active child WebView and live host interaction; they were not performed in this verification. **Do not mark full Windows/native platform acceptance complete until they pass.**

## Scope limits

This audit verifies the restructure and existing Go/Rust/React ownership contracts. It does not add Browser Admin pages, parity features, a second runtime authority, a new transport or a packaging/release gate. Existing Linux Rust tests and jsdom browser tests cannot certify actual WebView2 behavior.
