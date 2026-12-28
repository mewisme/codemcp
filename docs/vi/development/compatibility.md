# Khả năng tương thích

**Ngôn ngữ:** [English](../../development/compatibility.md) · **Tiếng Việt**.

Phân biệt rõ **supported** (được sản phẩm nhắm tới), **tested** (có test thật trong repository), và **not tested** (chưa có bài test trong repo). Không suy diễn khả năng tương thích vượt quá bảng coverage.

## Editor và host

CodeMCP hỗ trợ **Microsoft Visual Studio Code** Stable/Insiders; chưa kiểm thử trên editor khác. Extension ID `mewisme.codemcp` với `engines.vscode=^1.82.0` và `extensionKind=["workspace","ui"]`: một extension host duy nhất trong window, tại nơi workspace chạy. Gateway và active workspace có phạm vi theo host; local window và WSL window là hai host khác nhau.

| Môi trường | Mức kiểm thử |
| --- | --- |
| Windows x64, VS Code 1.82.0, Stable, Insiders, local | Host suites cho tool, browser (Camoufox) và view; smoke cài sạch |
| Remote - WSL (Debian Linux x64) Stable/Insiders | `integration-tests/run-remote.mjs`; cài gói Linux phía remote, gateway và native module hoạt động. Chưa test browser qua remote host |
| Linux x64 editor local | Rust/TS suites; Linux CI chạy host suite bằng virtual display |
| Remote - SSH, Dev Containers, Codespaces | Chưa test; WSL chỉ xác minh tách UI/workspace, không chứng minh SSH network |
| macOS arm64 và x64, Linux arm64 | Có gói; CI chạy test Rust, TypeScript, host suite và smoke cài sạch trên runner của từng loại. Chưa thử trên máy desktop thật |
| Windows arm64, Alpine (musl), ARM 32-bit | Không build gói |
| VS Code < 1.82 | Không hỗ trợ; `engines.vscode` chặn cài |

## Gói phát hành

| Gói | Cách kiểm tra |
| --- | --- |
| `codemcp-<version>-win32-x64.vsix` | `verify-vsix` (single extension, integrity, thông báo giấy phép, yêu cầu hệ thống, không developer paths/credentials), smoke cài sạch không Rust trên PATH, host suites |
| `codemcp-<version>-linux-x64.vsix` | `verify-vsix`; cài lên VS Code Server trong WSL |
| `codemcp-<version>-linux-arm64.vsix`, `-darwin-arm64.vsix`, `-darwin-x64.vsix` | `verify-vsix`; smoke và host test trên runner của nền tảng đó |

Binary cần gì từ máy (`verify-vsix` kiểm tra trên chính binary):

- **Windows x64:** không cần gì ngoài Windows. C runtime được link tĩnh nên không cần Visual C++ Redistributable.
- **Linux x64 và arm64:** glibc 2.17 trở lên. Không hỗ trợ bản phân phối dùng musl như Alpine.

VSIX chưa được ký mã; kiểm tra toàn vẹn qua `SHA256SUMS.txt` và CycloneDX SBOM đặt bên cạnh ([phát hành](releasing.md)). Trang cài đặt công khai: [VS Marketplace](https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp), [Open VSX](https://open-vsx.org/extension/mewisme/codemcp).

## Engine trình duyệt

| Engine | Mặc định | Hoạt động |
| --- | --- | --- |
| Camoufox | Engine duy nhất | Asset Manager cài từ Runtimes & Assets (Windows x64, Linux x64/arm64, macOS x64/arm64; không có bản Windows ARM64, 32-bit hay musl). Đã kiểm chứng trực tiếp trên Windows x64 và Linux x64 |
| Integrated Browser, Chrome/Edge/Chromium đã cài, driver CDP, fallback giữa các engine | Đã gỡ | Không còn code, setting, lệnh hay nút nào |

## Tính năng và coverage

| Tính năng | Test đã có / giới hạn |
| --- | --- |
| Workspace duy nhất, generation fencing, handoff, blocked | Coordinator, gateway IPC, E2E với race ngẫu nhiên, editor thật |
| MCP `2026-07-28` và legacy, Tasks | Conformance riêng, official TypeScript SDK và `rmcp` |
| Editor tools, approval, terminal `run_command` | Editor thật |
| Permission mode, operations, Stop eligible & Deactivate | Host suite gateway thật + child process trên Windows và runner CI Linux/macOS, VS Code 1.82/Stable/Insiders; chưa test SSH/Dev Container |
| Subagent trên model API | Gateway với HTTP test server cục bộ phát lại hình dạng đã được tài liệu hóa của OpenAI Chat Completions, OpenAI Responses và Anthropic Messages; endpoint thật không nằm trong test tự động |
| OpenAI Secure MCP Tunnel | Wire protocol/client trên control-plane double; chưa test service OpenAI thật |
| Cloudflare Quick Tunnel | Mock Edge và live run opt-in `CODEMCP_LIVE_QUICK_TUNNEL=1` trên Windows x64 |
| Cloudflare Named Tunnel Access/OAuth | Edge giả lập gồm registration, remote config, request, reconnect, shutdown và JWT/OAuth E2E; chưa có automated test trên Named thật |
| UDP/QUIC bị chặn | Theo thiết kế trả `retrying`; không có HTTP/2 fallback |
| OAuth server | Authorization/resource/consent trên gateway thật + window double. Live HTTPS Quick Tunnel đã chạy với Codex CLI và generic DCR+PKCE; ChatGPT/Claude web chưa được test OAuth thật; Quick hostname không ổn định |
| Local HTTP (mặc định tắt) | Gateway tests, không listener khi tắt, token rotation, revocation, descriptor |
| Skills/context/memory | SQLite/FTS5 thật, file/editor thật |
| Intelligence/edit/debug/test | Vitest native module thật + fake editor; host suites |
| Git planning và commit nguyên tử | Git thật, blob/tree binding, refresh index có lock, hooks, staging đồng thời, stale evidence trên Windows/Debian |
| Sidebar/Control Center | View-model, selectors, screenshot nhiều chiều rộng/theme từ window thật; keyboard/landmark/CSP/confirmation; chưa kiểm thử screen reader |
| Change journal, line attribution, drafts | Vitest Git repo thật, native module, alternate-index commit và WorkspaceHost thật + fake editor; chưa chạy full trên SSH/container/macOS |
| Command output artifacts | Process/file thật, paging, UTF-8 và secret split, limit, expiry, owner/activation; full disk chỉ được mô phỏng bằng thư mục không sử dụng được |
| AST cache | Rust tests và benchmark `cargo test --release -p codemcp-ast --test cache_bench -- --ignored --nocapture`; wiring editor có Vitest |
| OS automation, web search | Không cung cấp |
| Crash editor, WSL stop, SSH mất mạng, container restart | Chưa kiểm thử fault injection |

## CI

`.github/workflows/ci.yml` chạy kiểm tra version/notices, lint, typecheck một lần, và trên runner Linux (x64, arm64) và Windows: tests, host suites trên VS Code 1.82/Stable, package, `verify:vsix`, smoke cài sạch, checksum/SBOM, upload artifacts. Job audit riêng chạy `pnpm audit --prod` và `cargo deny check`. Các job theo gói đó (`platform.yml`) cũng chạy trên runner macOS arm64 và x64; chúng không chặn release vì runner macOS thường thiếu: release chỉ đòi job `Release gate`. VS Code Insiders chạy ở job advisory. **CI kiểm thử không đồng nghĩa publish**; việc phát hành được điều khiển riêng trong workflow release.