# Build và kiểm thử

**Ngôn ngữ:** [English](../../development/building-and-testing.md) · **Tiếng Việt**.

## Toolchain

| Công cụ | Phiên bản | Ghi chú |
| --- | --- | --- |
| Node.js | 22+ | |
| pnpm | Theo `packageManager` | |
| Rust | 1.100.1 (`rust-toolchain.toml`) | Edition 2024, MSRV 1.100 |
| CMake | Bản hiện đại trên `PATH` | Structural search dùng grammar WebAssembly qua wasmtime C API, cần CMake. Thiếu thì `cargo build` báo `failed to spawn cmake`. Có thể tắt feature `wasm` của `codemcp-ast`, nhưng grammar chưa link sẽ không khả dụng |
| VS Code | 1.147.0+ | Cho host tests; test runner tự tải editor cần dùng |

`cargo deny` chỉ cần khi chạy `pnpm audit`.

## Cấu trúc repository

| Đường dẫn | Thành phần |
| --- | --- |
| `crates/` | Rust workspace: `protocol`, `mcp`, `coordinator` (lease/journal), `gateway`, `native-workspace` (NAPI), `openai-tunnel`, `cf-tunnel` (connector nhúng, có `mock-edge`), `cloudflare` (Access JWT), `oauth`, `browser`, `agents`, `memory`, `ast`, `edit`, `diff`, `vcs`… |
| `extensions/codemcp` | Một VS Code extension; `src/ui`, `src/workspace`, `webview/`, `l10n/` |
| `packages/protocol` | Giao thức TypeScript tương ứng Rust |
| `integration-tests` | Test end-to-end Vitest, host VS Code thật, smoke, remote runner, visual capture |
| `scripts/` | Build, bundle, package, verify, release, đồng bộ version |
| `docs/` | Tài liệu |

## Lệnh

```sh
pnpm install --frozen-lockfile
pnpm build                      # Rust release + TypeScript bundles
node scripts/build-native.mjs --debug   # Rust debug nhanh, stage gateway và native module
pnpm build:ts                   # tsc -b + esbuild bundle
pnpm lint                       # ESLint, rustfmt check, clippy -D warnings
pnpm typecheck                  # tsc -b
pnpm test                       # vitest + cargo test --workspace
pnpm test:host                  # VS Code thật: 1.147.0, Stable, Insiders
node integration-tests/smoke.mjs        # Cài VSIX sạch, không cần Rust trên PATH
node integration-tests/run-remote.mjs <wsl-distro> [stable|insiders|x.y.z]  # Remote WSL
pnpm package                    # VSIX từng nền tảng trong dist-vsix/
pnpm verify:vsix                # Kiểm tra developer paths, secrets, private refs
pnpm audit                      # pnpm audit --prod + cargo deny check
```

Sau **mọi sửa đổi Rust** phải rebuild native trước Vitest/host suites; sau thay đổi TypeScript chạy `pnpm build:ts`. Gateway cũ thường báo `unknown method`. Trên Linux nên đặt `CARGO_TARGET_DIR` ngoài Windows mount.

## Các lớp test

| Lớp | Vị trí | Ghi chú |
| --- | --- | --- |
| Rust | `cargo test --workspace`, `crates/*/tests/` | Test crate |
| TypeScript | `vitest` trong `packages/*/test`, `extensions/*/test`, `integration-tests/test` | Cần staged gateway, `.node` và JS bundles; nếu thiếu, `beforeAll` có thể fail |
| Host | `integration-tests/host/suite-*.cjs` qua `pnpm test:host` | Chạy trong VS Code thật |
| Smoke/remote | `integration-tests/smoke.mjs`, `run-remote.mjs` | Cài sạch, Remote WSL |
| Real-window visual | `integration-tests/visual/{approvals,oauth,eval}.mjs --out <dir>` | VS Code desktop Windows qua DevTools; kiểm tra approval, consent, preview, nested eval, kernel và Runtimes & Assets; không chạy trong CI |

Nguyên tắc kiểm thử:

- Mỗi gateway test dùng `CODEMCP_STATE_DIR` riêng vì một gateway độc quyền một state dir. Có thể giảm `CODEMCP_TRANSFER_DEADLINE_MS` và `CODEMCP_HOLDER_GRACE_MS` cho E2E.
- Local HTTP mặc định tắt. Test cần `mcp-endpoint.json` thì đặt `Config::local_http_enabled` hoặc `CODEMCP_LOCAL_HTTP=1`.
- Double phải được ghi nhãn: `fake-browser`, Cloudflare `mock-edge`, `fake-editor`, backend scripted. Mock chỉ chứng minh tính nhất quán, **không phải** tương thích với dịch vụ thật; production code không giả lập thành công.
- Eval chạy kernel thật: Python trên máy; Bun từ `CODEMCP_TEST_BUN` hoặc `PATH` cho test (sản phẩm dùng Asset Manager, không tìm Bun từ `PATH`). Thiếu runtime → skip, trừ khi `CODEMCP_REQUIRE_RUNTIMES=1` (CI sẽ fail).
- Test network/live opt-in: `CODEMCP_NET_TESTS=1`, `CODEMCP_BENCH=1`, `CODEMCP_LIVE_QUICK_TUNNEL=1`. Browser test skip nếu không có Camoufox (`CODEMCP_CAMOUFOX_EXE`); symlink/file-mode test skip ở nền tảng không tạo được.
- Chạy nhiều lần test nhạy cảm timing và assert thuộc tính thực thay vì thứ tự start đồng thời.

## Browser dành cho phát triển

Camoufox là engine trình duyệt duy nhất, cho phát triển lẫn live test. Test thủ công với ChatGPT/Claude dùng lại một profile Camoufox có giao diện mà **người dùng tự đăng nhập** một lần (Browser hub hoặc Agent backends). Không script đăng nhập, không đọc, in hoặc commit cookies/token. `<repo>/.local/chrome/` chỉ là phần còn lại của đường Chrome đã bị gỡ; không gì đọc hay xóa nó.

Các harness cần Camoufox (`integration-tests/visual/*.mjs`, `integration-tests/run.mjs`, test live của Asset Manager) giữ archive đã xác minh tại `<repo>/.local/camoufox-cache/` (gitignored; đổi bằng `CODEMCP_ASSET_CACHE`), nên chỉ lần chạy đầu phải tải. Asset Manager băm archive trong cache và so với digest GitHub công bố trước khi cài. Biến này không được đặt trong production.

### Kiểm tra live thủ công

`scripts/live-oauth.mjs <https-origin>` chạy OAuth client với dynamic registration và PKCE đến HTTPS MCP origin thật, chỉ in output đã làm sạch; bạn phải duyệt consent trong editor. `scripts/live-managed.mjs` kết nối local endpoint của gateway đang chạy để test managed agent. Không chạy các script này trong CI.

## Version và giao thức

Extension, protocol package, integration tests và Cargo workspace cùng một version (`pnpm versions:check`, `pnpm versions:set <x.y.z>`). Các component khác version sẽ từ chối liên lạc. Thêm field envelope mới phải cập nhật **cả** `crates/protocol` và `packages/protocol`. Native module cũng validate frame nên phải chạy host suite, không chỉ Vitest.

## Quy ước

- **Rust:** `max_width=100`, `unsafe_code="deny"`; ngoại lệ có chú thích `// SAFETY:`. Public item cần docs. Wire field `camelCase` với `deny_unknown_fields`. Release dùng `panic="abort"`: trả lỗi thay vì panic.
- **TypeScript:** `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`; ESLint cấm `any`, `==`, `console` trong source. Tool không import `vscode` trực tiếp; dùng `ToolCtx`.
- **Thêm tool:** khai báo `ToolDef` tại `crates/gateway/src/tools.rs`, governance tại `governance.rs`, implementation tại `extensions/codemcp/src/workspace/catalog.ts` với cùng category (test kiểm tra parity), cập nhật [Tools](../reference/tools.md).
- **Text UI:** dùng `t("area.scope.slug", { name })` với key phẳng trong `extensions/codemcp/l10n/en.json` và `l10n/vi.json` (Webview dùng key `web.*`); số nhiều dùng key `_one`/`_other` kèm `count`. Sau khi sửa catalog chạy `node scripts/check-l10n.mjs --write` (sắp xếp và sinh `src/i18n-messages.gen.ts`), rồi `node scripts/check-l10n.mjs` phải pass.