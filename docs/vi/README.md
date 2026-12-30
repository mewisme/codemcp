<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../assets/branding/svg/dark/codemcp-wordmark-dark.svg">
    <img src="../../assets/branding/svg/light/codemcp-wordmark-light.svg" width="360" alt="CodeMCP cho Visual Studio Code">
  </picture>
</h1>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp"><img src="https://vsmarketplacebadges.dev/version-short/mewisme.codemcp.svg?style=flat-square&amp;label=VS%20Marketplace" alt="Phiên bản VS Marketplace"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp"><img src="https://vsmarketplacebadges.dev/installs-short/mewisme.codemcp.svg?style=flat-square&amp;label=VS%20Installs" alt="Lượt cài đặt VS Marketplace"></a>
  <a href="https://open-vsx.org/extension/mewisme/codemcp"><img src="https://img.shields.io/open-vsx/v/mewisme/codemcp?style=flat-square&amp;label=Open%20VSX" alt="Phiên bản Open VSX"></a>
  <a href="https://open-vsx.org/extension/mewisme/codemcp"><img src="https://img.shields.io/open-vsx/dt/mewisme/codemcp?style=flat-square&amp;label=OVSX%20Downloads" alt="Lượt tải Open VSX"></a>
</p>

<p align="center">
  <strong>Ngôn ngữ:</strong> <a href="../../README.md">English</a> · <strong>Tiếng Việt</strong> · <a href="index.md">Mục lục tài liệu</a>
</p>

CodeMCP cho phép các MCP client làm việc trực tiếp với workspace bạn đang mở trong VS Code. Client có thể đọc, tìm kiếm, chỉnh sửa file và chạy lệnh thông qua API của chính editor. Theo mặc định, những thao tác thay đổi trạng thái phải được bạn xác nhận trong VS Code.

<p align="center">
  <a href="https://youtu.be/71zWcGyt2Cw"><img src="../images/codemcp-once-cover.jpg" alt="Xem video giới thiệu CodeMCP (75 giây): khách bị trừ tiền hai lần, AI trong khung chat của bạn sửa lỗi" width="49%"></a>
  <a href="https://youtu.be/dvyUQpAX8Hc"><img src="../images/codemcp-getting-started-cover.jpg" alt="Xem video hướng dẫn CodeMCP Getting Started" width="49%"></a>
</p>
<p align="center">
  <a href="https://youtu.be/71zWcGyt2Cw">Video giới thiệu 75 giây</a> · <a href="https://youtu.be/dvyUQpAX8Hc">Hướng dẫn Getting Started</a> (8 phút 40 giây, tiếng Anh), từ lúc cài đặt đến khi có một tính năng chạy được
</p>

CodeMCP là **một extension duy nhất** (`mewisme.codemcp`). Extension hoạt động tại nơi chứa dự án (máy local, WSL, SSH hoặc Dev Container) và quản lý Rust gateway chạy cùng môi trường đó. CodeMCP hoạt động với **Microsoft Visual Studio Code** (Stable).

> [!IMPORTANT]
> Workspace Trust và hệ thống phê duyệt là **chính sách**, không phải môi trường cách ly (OS sandbox). Lệnh đã được phê duyệt chạy với đầy đủ quyền của người dùng. Đọc [mô hình bảo mật](concepts/security.md) trước khi công khai workspace qua mạng.

## Tính năng

| Nhóm | Khả năng | Chi tiết |
| --- | --- | --- |
| Chế độ công cụ MCP | Code mode (mặc định): client chỉ thấy `search` và `execute`, dùng để tìm công cụ gốc rồi gọi chúng hoặc chạy Python/JavaScript/TypeScript. Direct mode liệt kê mọi công cụ. Mô hình khám phá và chạy code lấy cảm hứng từ Cloudflare, chạy trên runtime cục bộ và cơ chế phân quyền của CodeMCP; không phải Cloudflare Workers và code không bị sandbox | [Chế độ MCP](reference/mcp-modes.md) |
| Công cụ tích hợp editor | Đọc buffer chưa lưu, tìm kiếm, diagnostics, symbol, định nghĩa/tham chiếu, tìm kiếm AST, sửa nhiều file có xác minh, Git, debug, test và chạy lệnh trong terminal | [Tools](reference/tools.md) |
| Một workspace hoạt động | Mỗi máy chỉ có một workspace active tại một thời điểm; mỗi lời gọi gắn với window, workspace và activation generation | [Điều phối](concepts/coordination.md) |
| Workspace nhiều thư mục | Mỗi lời gọi nhắm đúng một thư mục theo root id; đổi thư mục giữa chừng thì lời gọi bị từ chối | [Multi-root](concepts/multi-root.md) |
| Phê duyệt và phân quyền | Các thao tác ghi, chạy lệnh, mạng, điều khiển mặc định hỏi người dùng. Năm chế độ: Read Only, Ask for Approval, Auto Execute, Trusted Workspace, Full Control | [Quyền và thao tác](guides/permissions-and-operations.md) |
| Transport | Local HTTP (mặc định tắt), OpenAI Secure MCP Tunnel, Cloudflare Named và Quick Tunnel với connector nhúng | [Kết nối](connections/overview.md) |
| OAuth cho client từ xa | OAuth 2.1, duyệt consent trong editor, grant theo scope và có thể thu hồi | [OAuth](connections/oauth.md) |
| Telegram (tùy chọn) | Chat riêng 1:1 với bot để nhận thông báo và giám sát chỉ-đọc, ghép đôi bằng một mã do bạn duyệt trong VS Code | [Telegram](integrations/telegram.md) |
| Công cụ trình duyệt | Camoufox, Firefox tăng cường quyền riêng tư của CodeMCP, cài từ Runtimes & Assets; không còn engine trình duyệt nào khác | [Trình duyệt](guides/browser.md) |
| Subagent (tự nguyện bật) | Client giao một tác vụ có giới hạn cho model API bạn đã cấu hình. Mỗi lượt chạy có scope, giới hạn công cụ, đường dẫn và budget riêng, và mọi lệnh gọi có tác động của nó được phê duyệt như lệnh gọi khác | [Subagent](guides/subagent.md) |
| Skill, context và memory | Skill và project context chỉ đọc; memory lưu riêng bằng SQLite/FTS5 | [Memory và skills](guides/memory-and-skills.md) |
| Operations | Theo dõi cuộc gọi, process, test, phiên debug và browser đang chạy; có cơ chế dừng và báo nguyên nhân không thể deactivate | [Operations](guides/permissions-and-operations.md) |

Kernel Python/Bun duy trì trạng thái phía sau `execute` được mô tả trong [Execute](reference/eval.md). CodeMCP không cung cấp OS automation và web search như tính năng độc lập.

## Yêu cầu hệ thống

| Thành phần | Yêu cầu |
| --- | --- |
| Editor | Visual Studio Code **1.82.0 trở lên**, Stable |
| Gói nền tảng | `win32-x64`, `linux-x64`, `linux-arm64`, `darwin-arm64` (Apple Silicon) và `darwin-x64` (Intel). Các target khác chưa được build |
| Máy remote | Cài gói dành cho **nền tảng remote**. Remote - WSL có kiểm thử; SSH và Dev Container cùng cơ chế nhưng chưa được kiểm thử đầy đủ ([tương thích](development/compatibility.md)) |
| Build từ source | Node 22+, pnpm, Rust 1.101.0, CMake ([build và test](development/building-and-testing.md)) |

## Bắt đầu nhanh

1. **Cài extension đã phát hành** trên [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp) hoặc [Open VSX](https://open-vsx.org/extension/mewisme/codemcp). Nếu muốn tự build, chạy `pnpm install --frozen-lockfile && pnpm build && pnpm package` rồi cài file VSIX:

   ```sh
   code --install-extension dist-vsix/codemcp-<version>-<platform>.vsix
   ```

   Reload cửa sổ. Gateway và native module đi kèm extension, không cần cài riêng.
2. Mở một folder và chọn **Trust workspace**. Với workspace chưa tin cậy, extension chỉ báo trạng thái.
3. Mở **CodeMCP** trên Activity Bar → **Activate Here**.
4. Mở **Control Center → Overview**: gateway phải báo `Ready`; permission mode thường là `Ask for Approval`.
5. Với client cùng máy, bật **Connections → Local MCP → Local MCP HTTP**, chọn **Copy connection**, rồi dán vào MCP client. Đây là Streamable HTTP tại `http://127.0.0.1:<port>/mcp` với bearer token ngẫu nhiên theo mỗi lần bật.

Theo mặc định, **không có listener hay endpoint công khai** cho đến khi bạn chủ động bật transport. Xem [bắt đầu nhanh](getting-started/quick-start.md) và [hướng dẫn kết nối ChatGPT](connections/chatgpt-setup.md).

## Cách hoạt động

```mermaid
flowchart LR
  C1[MCP client local] --> G
  C2[OpenAI, Cloudflare và OAuth] -->|tunnel| G
  subgraph Host["Máy chứa dự án: local, WSL, SSH, container"]
    E["Extension CodeMCP<br/>UI và workspace"]
    G["Rust gateway<br/>MCP, chính sách, tunnel, browser"]
    N["Native module<br/>edit, AST, Git, memory"]
    E <-->|IPC| G
    E --- N
  end
  G -->|automation pipe| B[Camoufox]
```

Mọi cuộc gọi đều đi qua gateway để kiểm tra rate limit, ràng buộc workspace lease, review, permission mode, approval và audit rồi mới đến extension thực thi. Chính sách nằm ở Rust; TypeScript chỉ hiển thị lời nhắc và thực thi thao tác đã được cho phép. Đọc [kiến trúc](concepts/architecture.md).

## Tài liệu

[Xem toàn bộ mục lục tiếng Việt](index.md) · [English](../README.md).

| Bạn muốn… | Tài liệu |
| --- | --- |
| Cài đặt và kết nối MCP client | [Bắt đầu nhanh](getting-started/quick-start.md), [Kết nối](connections/overview.md) |
| Kết nối ChatGPT bằng OpenAI Tunnel hoặc Cloudflare Named + OAuth | [Hướng dẫn từng trường và từng URL](connections/chatgpt-setup.md) |
| Sử dụng giao diện CodeMCP | [Editor UI](guides/editor-ui.md) |
| Hiểu permission mode và phê duyệt | [Quyền và thao tác](guides/permissions-and-operations.md), [Tools](reference/tools.md) |
| Cấu hình CodeMCP | [Configuration](reference/configuration.md), [Storage](reference/storage.md) |
| Hiểu thiết kế và các rủi ro | [Architecture](concepts/architecture.md), [Security](concepts/security.md) |
| Xử lý lỗi | [Troubleshooting](troubleshooting.md) |
| Build, test và phát hành | [Building and testing](development/building-and-testing.md), [Releasing](development/releasing.md) |
| Máy chủ MCP upstream và file định nghĩa: quyết định, chưa hỗ trợ, quay lại | [Hạ tầng capability](development/capability-infrastructure.md) |

## Giới hạn đã biết

- Lượt chạy subagent nằm trong bộ nhớ: gateway khởi động lại thì quên chúng cùng kết quả ([Subagent](guides/subagent.md)).
- Gateway và workspace active có phạm vi **mỗi host**: cửa sổ local và cửa sổ WSL có thể thuộc hai host khác nhau.
- Các gói VSIX chưa được ký mã. macOS và Linux arm64 chỉ được kiểm thử trên runner CI; Remote - SSH và Dev Container chưa được kiểm thử.
- OpenAI Tunnel đã được kiểm thử với control-plane giả lập; Named Tunnel với Cloudflare Edge giả lập ([khả năng tương thích](development/compatibility.md)).

## Đóng góp, bảo mật và giấy phép

- Đóng góp: [CONTRIBUTING.md](../../CONTRIBUTING.md) (phát triển tại nhánh mặc định); quy tắc: [CODE_OF_CONDUCT.md](../../CODE_OF_CONDUCT.md); hỗ trợ: [SUPPORT.md](../../SUPPORT.md).
- Báo cáo vấn đề bảo mật riêng tư theo [SECURITY.md](../../SECURITY.md), không đăng công khai.
- Giấy phép [MIT](../../LICENSE); thông báo bên thứ ba: [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md).
- Lịch sử phát hành: [CHANGELOG.md](../../CHANGELOG.md).
