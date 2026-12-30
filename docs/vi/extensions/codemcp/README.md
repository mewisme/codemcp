<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../../../assets/branding/svg/dark/codemcp-wordmark-dark.svg">
    <img src="../../../../assets/branding/svg/light/codemcp-wordmark-light.svg" width="360" alt="CodeMCP cho Visual Studio Code">
  </picture>
</h1>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp"><img src="https://vsmarketplacebadges.dev/version-short/mewisme.codemcp.svg?style=flat-square&amp;label=VS%20Marketplace" alt="Phiên bản VS Marketplace"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp"><img src="https://vsmarketplacebadges.dev/installs-short/mewisme.codemcp.svg?style=flat-square&amp;label=VS%20Installs" alt="Lượt cài đặt VS Marketplace"></a>
  <a href="https://open-vsx.org/extension/mewisme/codemcp"><img src="https://img.shields.io/open-vsx/v/mewisme/codemcp?style=flat-square&amp;label=Open%20VSX" alt="Phiên bản Open VSX"></a>
  <a href="https://open-vsx.org/extension/mewisme/codemcp"><img src="https://img.shields.io/open-vsx/dt/mewisme/codemcp?style=flat-square&amp;label=OVSX%20Downloads" alt="Lượt tải Open VSX"></a>
</p>

<p align="center">
  <strong>Ngôn ngữ:</strong> <a href="https://github.com/mewisme/codemcp/blob/HEAD/extensions/codemcp/README.md">English</a> · <strong>Tiếng Việt</strong> · <a href="../../index.md">Mục lục tài liệu</a>
</p>

Kết nối ChatGPT, Claude hoặc MCP client khác với dự án đang mở trong VS Code. AI có thể đọc và tìm kiếm code, chỉnh sửa, chạy lệnh/test, dùng Git và debug **trực tiếp thông qua editor**, với mọi thay đổi cần bạn phê duyệt theo chế độ mặc định.

[![Xem video giới thiệu CodeMCP (75 giây): khách bị trừ tiền hai lần, AI trong khung chat của bạn sửa lỗi](https://raw.githubusercontent.com/mewisme/codemcp/HEAD/docs/images/codemcp-once-cover.jpg)](https://youtu.be/71zWcGyt2Cw)

**Hướng dẫn đầy đủ:** [video Getting Started](https://youtu.be/dvyUQpAX8Hc) (8 phút 40 giây, tiếng Anh), từ lúc cài đặt đến khi có một tính năng chạy được.

Hoạt động với **Microsoft Visual Studio Code** (từ 1.82, Stable), local/WSL/SSH/Dev Container.

## Những gì bạn có

- **Editor thật, không phải bản sao:** AI thấy file đang mở, buffer chưa lưu; tận dụng language extension, diagnostics và debugger của bạn.
- **Bạn kiểm soát mọi thứ:** trước khi chạy command hoặc thay đổi file, xem chính xác command/diff và Allow hoặc Deny.
- **Sửa code có guard:** refactor/rename nhiều file **all-or-nothing**, từ chối nếu file đã thay đổi sau preview.
- **Run, test, debug:** lệnh chạy trong terminal hiện hữu, AI có thể chạy test và điều khiển debugger.
- **Git không bất ngờ:** review thay đổi, chia commits mà không đụng nội dung user đã stage; không tự push.
- **Kết nối linh hoạt:** ChatGPT, Claude hoặc MCP client local, Cloudflare Tunnel, OpenAI Tunnel và OAuth.
- **Browser và memory:** browser tools, project skills và memory riêng có thể dùng giữa các session.
- **Dùng MCP server của bạn:** server khai báo trong `mcp.json` chỉ chạy sau khi bạn tin cậy, và qua cùng cơ chế phê duyệt như tool có sẵn.
- **Token riêng cho từng ứng dụng:** đặt quyền, kết nối và hạn dùng riêng cho mỗi client.
- **Nhiều thư mục trong một cửa sổ:** lời gọi ghi hoặc chạy command phải chỉ rõ thư mục đích, hoặc thao tác trên thứ đã gắn với một thư mục.
- **Tắt mặc định:** không mở port, tunnel hoặc sign-in cho tới khi bạn bật, không cần cài gateway riêng.

## Chế độ công cụ MCP

- **Code mode** (mặc định): client chỉ thấy hai tool. `search` tìm tool, `execute` gọi một tool
  (`{"action":"call","tool":"read_file","args":{"path":"a.ts"}}`) hoặc chạy code gọi nhiều tool.
  Nhờ vậy định nghĩa tool không chiếm ngữ cảnh của model.
- **Direct mode:** mọi tool gốc được liệt kê riêng, dành cho client cần như vậy.

Đặt `codemcp.mcp.mode` rồi kết nối lại client. Quyền và phê duyệt giống nhau ở cả hai chế độ.

## Code tools

| Nhóm | Khả năng |
| --- | --- |
| **Đọc/tìm kiếm** | `read_file` ưu tiên buffer chưa lưu, line range/paging/outline; `list_files`, `search_text` literal/regex, `workspace_info`, `project_context` |
| **Language intelligence** | Diagnostics, symbol/definition/reference/implementation, hover/code action từ language extensions đã cài |
| **Structural search** | `ast_search` với `$A`/`$$A` trong 57 ngôn ngữ (18 built-in, 39 tải có pin/checksum) |
| **Refactoring** | `lsp_rename`/`ast_rewrite` trả preview/diff; `edit_apply` áp dụng toàn bộ hoặc không, từ chối khi stale |
| **Editing** | `edit_file`, `edit_lines` (anchor hash), `write_file`, `delete_path` (trash nếu có), `rename_path`; undo, formatting, dirty buffer theo hành vi editor |
| **Changes** | `changes_list` hiển thị edit CodeMCP đã thực hiện cho caller và xác minh bằng read-back; không lưu source text |

## Git

- `git_status`, `git_diff`, `git_log`, `git_show`, `git_hunks` dùng option read-only cố định, không pager/external diff.
- **Merge conflict:** liệt kê mọi vùng xung đột với ba phía, preview giải quyết một vùng.
- **Commit plan:** `git_draft` phân loại hunk theo provenance own/other/mixed/unattributed; `git_commit_plan` validate message và nhóm; `git_commit_apply` tạo commit qua alternate index, **không đụng user-staged content**, chạy hooks của user và không push/amend/reset.

## Run, test, debug và execute

- **Commands:** `run_command` và `process_start` trong terminal `CodeMCP:` hiển thị, exit code thật, cancel kill process tree; output mask secrets, output dài đọc qua `artifact_read`.
- **Tests:** `test_discover` tìm entry point npm/cargo/go/pytest; `test_run` đọc JUnit/TAP và chỉ công nhận report tạo trong lần chạy hiện tại.
- **Debugging:** launch từ `launch.json`, adopt session user mở, step/inspect stack/scope/variable, breakpoint và evaluate qua public Debug API.
- **Eval:** Python và Bun (JS/TS) kernel giữ trạng thái, cell gọi CodeMCP tool qua bridge và mỗi nested call vẫn cần approval.
- **Embedded shell:** mặc định, lệnh chạy bằng bash engine tích hợp nên hoạt động giống nhau trên mọi nền tảng. Shell của nền tảng chỉ được dùng khi lệnh gọi yêu cầu, hoặc trên host không có engine này.

## Trình duyệt, subagent, memory và skills

- **Browser:** mở/điều hướng/click/type/snapshot/screenshot trong Camoufox, trình duyệt do CodeMCP cài từ Runtimes & Assets. Không có engine trình duyệt nào khác; web content đánh dấu untrusted.
- **Subagent:** client có thể giao một tác vụ có giới hạn cho model API bạn đã cấu hình, với scope, giới hạn đường dẫn và budget riêng. Tắt mặc định. Tác vụ và kết quả công cụ mà model đọc được gửi tới nhà cung cấp đó.
- **Memory:** memory per-workspace riêng (SQLite full-text) có provenance; nội dung MCP caller ghi là **unverified claim**.
- **Skills/context:** skill read-only và project guidance có nguồn, budget và che dữ liệu nhạy cảm.
- **Operations:** theo dõi call/process/test/debug/browser, dừng và nguyên nhân chặn Deactivate.

## Approval và permission modes

Read không hỏi. Tool effectful tuân theo permission mode:

| Mode | Read | Write | Execute | Network | Control |
| --- | --- | --- | --- | --- | --- |
| Read Only | allow | deny | deny | deny | deny |
| Ask for Approval (mặc định) | allow | ask | ask | ask | ask |
| Auto Execute | allow | ask | auto | ask | ask |
| Trusted Workspace | allow | auto | auto | ask | ask |
| Full Control | allow | auto | auto | auto | auto |

Approval và OAuth consent là **trang editor**, không có toast trước. Trang hiển thị subject chính xác và diff/content preview chỉ đọc. Đóng trang, timeout, mất kết nối hoặc không mở được → **Deny**. Authentication, scopes, Workspace Trust, validation, rate limit và audit vẫn áp dụng trong mọi mode.

## Kết nối MCP client

**Hướng dẫn ChatGPT:** [English](https://github.com/mewisme/codemcp/blob/HEAD/docs/connections/chatgpt-setup.md) · [Tiếng Việt](../../connections/chatgpt-setup.md).

| Transport | Ý nghĩa |
| --- | --- |
| Local HTTP | Streamable HTTP tại `http://127.0.0.1:<port>/mcp`, bearer token ngẫu nhiên mỗi lần bật; mặc định tắt |
| OpenAI Secure MCP Tunnel | ChatGPT qua kết nối outbound |
| Cloudflare Quick / Named Tunnel | Rust connector nhúng, **không cloudflared process hoặc origin port** |
| OAuth 2.1 | Hosted client như ChatGPT/Claude; consent trong editor, grant theo scope và có thể revoke |

Mỗi MCP client có principal riêng: task/browser session/memory của caller khác không được tiết lộ.

## Bảo mật

- Policy ở **Rust gateway**; extension chỉ hiện prompt và chạy call đã được duyệt, fail closed.
- Credential file (`.env*`, `.npmrc`, key, `.git/config`) không được trả bởi read/search.
- Secret lưu trong SecretStorage, không trong settings/log/command line. Call history mask trước khi lưu, riêng tư và không tự upload.
- **Approval và Workspace Trust không phải sandbox.** Command hoặc `execute` cell được duyệt chạy với quyền user. Untrusted workspace chỉ báo status; virtual workspace không hỗ trợ.

## Bắt đầu

Cài từ [VS Marketplace](https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp) hoặc [Open VSX](https://open-vsx.org/extension/mewisme/codemcp), sau đó:

1. Mở folder và chọn Trust workspace.
2. Mở **CodeMCP** từ Activity Bar, chọn **Activate Here**.
3. Mở **Control Center → Overview**, kiểm tra gateway `Ready`.
4. Trong **Connections**, bật **Local MCP HTTP** và **Copy connection**; hoặc cấu hình tunnel và sao chép endpoint phù hợp vào MCP client.

## Commands và settings

Mở Command Palette và nhập **CodeMCP**.

| Command | Tác dụng |
| --- | --- |
| Open Control Center | Overview, connections, permissions, runtimes, About |
| Activate Here / Deactivate | Kích hoạt hoặc nhả workspace của window hiện tại |
| Local MCP HTTP: Enable | Bật loopback endpoint, copy kết nối |
| Cloudflare: Start Quick Tunnel | URL public tạm (chỉ dùng phát triển) |

| Setting | Ý nghĩa |
| --- | --- |
| `codemcp.localHttp.enabled` | Endpoint HTTP loopback, mặc định off |
| `codemcp.timeouts.waitSeconds` | Thời gian CodeMCP chờ phê duyệt (hết giờ là Deny; client dùng được `wait` có 10 phút) và chờ lời gọi đang chạy khi bạn chuyển workspace (hết giờ thì workspace bị chặn). Áp dụng khi gateway khởi động lần tới |
| `codemcp.approvals.notifyWhenUnfocused` | **Thông báo ngoài VS Code**: thông báo hệ thống khi có quyết định đang chờ và cửa sổ ở nền |
| `codemcp.browser.privateMode`, `codemcp.browser.allowPrivateNetwork` | Phiên Camoufox riêng tư bắt đầu thế nào, và trình duyệt có được vào mạng private hay không |
| `codemcp.eval.python.enabled`, `codemcp.eval.bun.enabled` | Bật các eval runtime |
| `codemcp.assets.autoDownload` | Cho phép tự tải và cập nhật Bun, Camoufox và Python (khi máy chưa có) |
| `codemcp.ast.downloadGrammars` | Cho tải structural-search grammar |
| `codemcp.language` | `auto`, `en` hoặc `vi` |

Các cấu hình khác ở Control Center và VS Code Settings → CodeMCP.

## Khắc phục sự cố

- **Gateway `Busy`:** gateway khác đang giữ state dir, có thể là tiến trình từ Remote window; đóng hoặc dừng process cũ.
- **Chỉ hiện “reporting”:** workspace chưa trusted; Trust rồi **Activate Here**.
- **`NotActive`/`WorkspaceChanged`:** window khác đã chiếm lease hoặc workspace đã đổi; Activate Here workspace mong muốn và thử lại.
- **Cloudflare không kết nối:** kiểm tra published hostname route và OAuth mode. Connector Named nhúng **không có origin port**. Quick Tunnel restart sẽ đổi URL và client phải cập nhật.
- **`execute` thiếu runtime:** Control Center → Runtimes & Assets để cài Bun hoặc Python, hoặc chọn Python interpreter.
- **Copy diagnostics** trong Control Center → About khi báo lỗi. Các trường hợp khác: [Troubleshooting](../../troubleshooting.md).

## Yêu cầu

- VS Code 1.82+ (Stable).
- Gói `win32-x64`, `linux-x64`, `linux-arm64`, `darwin-arm64` (Apple Silicon), `darwin-x64` (Intel). Remote window cần gói cho nền tảng remote; WSL có kiểm thử.
- Python và Bun tùy chọn cho `execute` (Bun, và Python khi máy chưa có, được tải vào extension storage).
- Hỗ trợ giao diện English/Tiếng Việt; setting `codemcp.language` có thể ghi đè ngôn ngữ editor.

## Đọc thêm

- [Mục lục tài liệu](../../index.md)
- [Bắt đầu nhanh](../../getting-started/quick-start.md)
- [Tool catalogue và approval](../../reference/tools.md)
- [Kết nối](../../connections/overview.md)
- [Quyền và thao tác](../../guides/permissions-and-operations.md)
- [Bảo mật](../../concepts/security.md)
- [Tham khảo cấu hình](../../reference/configuration.md)
