# Build và kiểm thử

**Ngôn ngữ:** [English](../../development/building-and-testing.md) · **Tiếng Việt**.

## Toolchain

| Công cụ | Phiên bản | Ghi chú |
| --- | --- | --- |
| Node.js | 22+ | |
| pnpm | Theo `packageManager` | |
| Rust | 1.101.0 (`rust-toolchain.toml`) | Edition 2024, MSRV 1.101 |
| CMake | Bản hiện đại trên `PATH` | Structural search dùng grammar WebAssembly qua wasmtime C API, cần CMake. Thiếu thì `cargo build` báo `failed to spawn cmake`. Có thể tắt feature `wasm` của `codemcp-ast`, nhưng grammar chưa link sẽ không khả dụng |
| VS Code | 1.82.0+ | Cho host tests; test runner tự tải editor cần dùng |

`cargo deny` chỉ cần khi chạy `pnpm audit`.

## Cấu trúc repository

| Đường dẫn | Thành phần |
| --- | --- |
| `crates/` | Rust workspace: `protocol`, `mcp`, `coordinator` (lease/journal), `gateway`, `native-workspace` (NAPI), `openai-tunnel`, `cf-tunnel` (connector nhúng, có `mock-edge`), `cloudflare` (Access JWT), `oauth`, `browser`, `llm-api` (giao thức model), `agent-runtime` (vòng lặp của subagent), `memory`, `ast`, `edit`, `diff`, `vcs`… |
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
node scripts/build-native.mjs --container   # Rust release như bản phát hành; trên Linux biên dịch trong image glibc 2.17 (cần Docker)
pnpm build:ts                   # tsc -b + esbuild bundle
pnpm lint                       # ESLint, rustfmt check, clippy -D warnings
pnpm typecheck                  # tsc -b, và extension host không dùng Node API mới hơn 18.15
pnpm test                       # vitest + cargo test --workspace
pnpm test:host                  # VS Code thật: 1.82.0, Stable, Insiders
node integration-tests/smoke.mjs        # Cài VSIX sạch, không cần Rust trên PATH
node integration-tests/run-remote.mjs <wsl-distro> [stable|insiders|x.y.z]  # Remote WSL
pnpm package                    # VSIX từng nền tảng trong dist-vsix/
pnpm verify:vsix                # Kiểm tra developer paths, secrets, giấy phép còn thiếu, binary đòi hệ thống quá mới
pnpm audit                      # pnpm audit --prod + cargo deny check
```

Sau **mọi sửa đổi Rust** phải rebuild native trước Vitest/host suites; sau thay đổi TypeScript chạy `pnpm build:ts`. Gateway cũ thường báo `unknown method`. Trên Linux nên đặt `CARGO_TARGET_DIR` ngoài Windows mount. `pnpm build` thường trên Linux tạo binary cho máy có glibc bằng hoặc mới hơn; `verify:vsix` không chấp nhận binary đó làm bản phát hành.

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
- Double phải được ghi nhãn: Cloudflare `mock-edge`, `fake-editor`, backend scripted. Mock chỉ chứng minh tính nhất quán, **không phải** tương thích với dịch vụ thật; production code không giả lập thành công.
- Eval chạy kernel thật: Python trên máy; Bun từ `CODEMCP_TEST_BUN` hoặc `PATH` cho test (sản phẩm dùng Asset Manager, không tìm Bun từ `PATH`). Thiếu runtime → skip, trừ khi `CODEMCP_REQUIRE_RUNTIMES=1` (CI sẽ fail).
- Test network/live opt-in: `CODEMCP_NET_TESTS=1`, `CODEMCP_BENCH=1`, `CODEMCP_LIVE_QUICK_TUNNEL=1`. Browser test skip nếu không có Camoufox (`CODEMCP_CAMOUFOX_EXE`). `CODEMCP_NET_TESTS=1 pnpm exec vitest run extensions/codemcp/test/assets-camoufox-live.test.ts` cài Camoufox và chạy mọi test trình duyệt bằng Rust trên đó (cũng là job CI advisory `live browser`); symlink/file-mode test skip ở nền tảng không tạo được.
- Chạy nhiều lần test nhạy cảm timing và assert thuộc tính thực thay vì thứ tự start đồng thời.

## Vòng dev trên VS Code Stable thật (agent tự reload)

`scripts/dev-ctl.mjs` cho phép script (hoặc coding agent) build, cài, reload một cửa sổ VS Code thật và biến workspace của nó
thành workspace CodeMCP đang active, không cần ai bấm gì. Nó dùng Stable thật nên settings, SecretStorage và đăng nhập provider
là của bạn. Cần extension phụ `integration-tests/dev-control` (`codemcp-dev.dev-control`), **không bao giờ đóng gói**
(`scripts/vsix-policy.mjs` làm `verify:vsix` thất bại nếu thấy nó).

```sh
node scripts/dev-ctl.mjs install-helper      # một lần: đóng gói + cài helper, tạo cờ `enabled`; reload cửa sổ một lần
node scripts/dev-ctl.mjs windows             # các cửa sổ đang sống và thư mục của chúng
node scripts/dev-ctl.mjs activate --open     # activate cửa sổ của --folder (mặc định: cwd); chưa có cửa sổ thì mở mới
node scripts/dev-ctl.mjs reload [--force]    # từ chối khi còn execute session hoặc subagent của bất kỳ ai đang chạy, trừ khi có --force
node scripts/dev-ctl.mjs cycle [--skip-build] # build debug + package, dừng gateway, cài VSIX, reload, activate, kiểm chứng
node scripts/dev-ctl.mjs disable             # helper trở lại trạng thái im lặng (xóa cờ)
```

Quy tắc: helper không làm gì nếu `<thư mục điều khiển>/enabled` không tồn tại (`%LOCALAPPDATA%\CodeMCP\dev-control`, hoặc
`~/.local/state/codemcp/dev-control`; đổi bằng `CODEMCP_DEV_CONTROL`). Lệnh là các file trong thư mục riêng của user, chỉ gồm
`reload`, `activate`, `reconcile`, `status`, bị xóa trước khi chạy và bị bỏ qua sau 30 giây. Activate là handoff thông thường
(`codemcp.activateHere`): lease bị chặn hoặc handoff không hoàn tất thì chỉ báo lỗi, không ép, và không bao giờ trả lời trang
approval. Việc kiểm chứng đi qua loopback MCP của gateway nên endpoint HTTP cục bộ phải bật. `CODEMCP_DEV_CODE` trỏ tới
`code`/`code.cmd` của editor cần điều khiển (mặc định: vị trí Stable chuẩn). Cửa sổ mở qua Remote chưa được hỗ trợ.

`reload` và `cycle` tìm việc đang chạy của mọi client, không chỉ của chính nó. Chúng cũng từ chối khi không kiểm tra được: endpoint
HTTP cục bộ đang tắt, gateway trả lỗi, hoặc helper trong cửa sổ cũ hơn script (chạy lại `install-helper` rồi reload cửa sổ). `cycle`
chỉ dừng gateway của extension đã cài trong editor đó, không bao giờ dừng gateway của một lần chạy test.

## Browser dành cho phát triển

Camoufox là engine trình duyệt duy nhất, cho phát triển lẫn live test. Không script đăng nhập, không đọc, in hoặc commit cookies/token. `<repo>/.local/chrome/` chỉ là phần còn lại của đường Chrome đã bị gỡ; không gì đọc hay xóa nó.

Các harness cần Camoufox (`integration-tests/visual/*.mjs`, `integration-tests/run.mjs`, test live của Asset Manager) giữ archive đã xác minh tại `<repo>/.local/camoufox-cache/` (gitignored; đổi bằng `CODEMCP_ASSET_CACHE`), nên chỉ lần chạy đầu phải tải. Asset Manager băm archive trong cache và so với digest GitHub công bố trước khi cài. Biến này không được đặt trong production.

### Kiểm tra live thủ công

`scripts/live-oauth.mjs <https-origin>` chạy OAuth client với dynamic registration và PKCE đến HTTPS MCP origin thật, chỉ in output đã làm sạch; bạn phải duyệt consent trong editor. Không chạy script này trong CI.

## Cache build của Cargo

```sh
pnpm cache:stats [--json]                    # chỉ đọc: dung lượng, chỗ trống, profile và crate lớn nhất
pnpm cache:prune:dry-run [--json]            # liệt kê những gì sẽ xóa, lý do và mã kế hoạch (plan id)
pnpm cache:prune --plan <id> [--json]        # xóa đúng kế hoạch đã xem lại
pnpm cache:clean -p <package> [--profile <name>]   # cargo clean cho package và/hoặc profile đã chọn
```

Ngưỡng dung lượng chỉ là khuyến nghị: dưới 30 GiB thì giữ nguyên, 30–50 GiB thì báo cáo, trên 50 GiB thì đề xuất dọn
chọn lọc, trên 80 GiB thì nên xem lại trước khi build lớn. Không có gì tự chạy (không hook, không tác vụ định kỳ) nên
cũng không cần tắt gì.

`cache:prune` chỉ xóa những gì `cargo metadata` chứng minh là đã lỗi thời: build unit của package trong workspace có
target không còn tồn tại (ví dụ integration test đã gộp), và thư mục incremental của crate mà không target hiện tại nào
có. Các bản build cũ của target vẫn còn thì không phân biệt được một cách an toàn nên chỉ được báo cáo và giữ lại, cũng
như registry, cache dùng chung, incremental đang dùng và artifact release. Lệnh từ chối khi `cargo` hoặc `rustc` đang
chạy (kể cả check của rust-analyzer), khi thư mục target không phải `<repo>/target` (thư mục chuyển hướng hoặc dùng chung
không rõ chủ sở hữu), khi gặp cấu trúc thư mục lạ, và với đường dẫn là symlink hay junction, chứa file lạ hoặc file được
git theo dõi. Nếu có gì thay đổi sau dry run, mã kế hoạch không còn khớp và không gì bị xóa.

`cache:clean` yêu cầu chọn rõ đối tượng, hiện dry run của chính Cargo cùng thư mục sẽ bị dọn và bắt bạn gõ lại lệnh;
lệnh này không bao giờ chạy `cargo clean` toàn bộ. Giống prune, lệnh từ chối thư mục target không phải `<repo>/target`
(ví dụ được đặt bằng `CARGO_TARGET_DIR` hoặc `build.target-dir`); với thư mục như vậy, hãy tự chạy
`cargo clean -p <package>`.

Khôi phục: mọi thứ bị xóa đều là output build, nên `cargo build` hoặc `cargo test` lần sau sẽ tạo lại phần cần thiết.
Nếu prune bị gián đoạn (hoặc file đang được dùng), chạy lại dry run: thư mục `*.codemcp-trash` còn sót sẽ được liệt kê và
lần prune tiếp theo hoàn tất việc xóa.

### Debug info trong bản build test

Bản build dev và test giữ line table (`debug = "line-tables-only"` trong `.cargo/config.toml`), nên backtrace có tên
file và dòng. Hai lựa chọn khác được bật theo từng lệnh bằng biến môi trường, không cần sửa file:

- Đầy đủ symbol cho debugger: `CARGO_PROFILE_TEST_DEBUG=2 cargo test -p codemcp-gateway --test runtime` (với gateway
  và native module là `CARGO_PROFILE_DEV_DEBUG=2`). File `.pdb` sẽ lớn hơn nhiều.
- Không có debug info: `CARGO_PROFILE_TEST_DEBUG=0`. Trên Windows, cách này link lại các binary test của gateway nhanh
  hơn khoảng 15% và bản build test từ đầu nhỏ hơn khoảng 0,9 GiB, nhưng backtrace mất file và dòng nên không đặt làm
  mặc định.

Đổi giá trị sẽ build lại các crate của workspace một lần, và thêm một lần khi đổi về.

## Version và giao thức

Extension, protocol package, integration tests và Cargo workspace cùng một version (`pnpm versions:check`, `pnpm versions:set <x.y.z>`). Các component khác version sẽ từ chối liên lạc. Thêm field envelope mới phải cập nhật **cả** `crates/protocol` và `packages/protocol`. Native module cũng validate frame nên phải chạy host suite, không chỉ Vitest.

## Quy ước

- **Rust:** `max_width=100`, `unsafe_code="deny"`; ngoại lệ có chú thích `// SAFETY:`. Public item cần docs. Wire field `camelCase` với `deny_unknown_fields`. Release dùng `panic="abort"`: trả lỗi thay vì panic.
- **TypeScript:** `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`; ESLint cấm `any`, `==`, `console` trong source. Tool không import `vscode` trực tiếp; dùng `ToolCtx`.
- **Thêm tool:** khai báo `ToolDef` tại `crates/gateway/src/tools.rs`, governance tại `governance.rs`, implementation tại `extensions/codemcp/src/workspace/catalog.ts` với cùng category (test kiểm tra parity), cập nhật [Tools](../reference/tools.md).
- **Text UI:** dùng `t("area.scope.slug", { name })` với key phẳng trong `extensions/codemcp/l10n/en.json` và `l10n/vi.json` (Webview dùng key `web.*`); số nhiều dùng key `_one`/`_other` kèm `count`. Sau khi sửa catalog chạy `node scripts/check-l10n.mjs --write` (sắp xếp và sinh `src/i18n-messages.gen.ts`), rồi `node scripts/check-l10n.mjs` phải pass.