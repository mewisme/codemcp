<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../assets/branding/svg/dark/codemcp-wordmark-dark.svg">
    <img src="../../assets/branding/svg/light/codemcp-wordmark-light.svg" width="300" alt="CodeMCP">
  </picture>
</p>

<h1 align="center">Tài liệu</h1>

<p align="center">
  <strong>Ngôn ngữ:</strong> <a href="../README.md">English</a> · <strong>Tiếng Việt</strong> · <a href="README.md">Trang giới thiệu dự án</a>
</p>

[README của dự án](README.md) trình bày CodeMCP và cách cài đặt. Mục lục này nhóm các hướng dẫn theo mục đích sử dụng. Các trang tiếng Việt có cấu trúc tương ứng với tài liệu tiếng Anh.

## Bắt đầu

| Tài liệu | Nội dung |
| --- | --- |
| [Bắt đầu nhanh](getting-started/quick-start.md) | Cài extension, kích hoạt workspace, kết nối client |
| [Khắc phục sự cố](troubleshooting.md) | Triệu chứng, nguyên nhân và cách xử lý |
| [README dành cho VS Code extension](extensions/codemcp/README.md) | Trang mô tả tính năng xuất hiện trên các chợ extension |

## Hướng dẫn

| Tài liệu | Nội dung |
| --- | --- |
| [Editor UI](guides/editor-ui.md) | Sidebar, Control Center, biểu mẫu và thanh trạng thái |
| [Capabilities](guides/capabilities.md) | Server MCP upstream, tin cậy, thông tin xác thực, và các định nghĩa bằng tệp |
| [Quyền và thao tác](guides/permissions-and-operations.md) | Năm permission mode, approval, dừng tác vụ |
| [Runtimes & Assets](guides/runtimes-and-assets.md) | Tải Bun, Python, kernel và quản lý runtime |
| [Trình duyệt](guides/browser.md) | Trình duyệt Camoufox, profile, viewer trực tiếp |
| [Subagent](guides/subagent.md) | Một tác vụ có giới hạn trên model API bạn đã cấu hình: model endpoint và key, định tuyến, giới hạn, công cụ, quyền, trạng thái lượt chạy |
| [Memory và skill](guides/memory-and-skills.md) | Skill, project context, memory |
| [Telemetry và báo cáo hỗ trợ](guides/telemetry-and-support-reports.md) | Số liệu ẩn danh opt-in, các sự kiện và mã được gửi, báo cáo hỗ trợ đọc trước khi gửi |
| [Activity và lịch sử cuộc gọi](guides/activity-and-call-history.md) | Input, output, approval, lưu giữ, export và xóa trace |

## Kết nối

| Tài liệu | Nội dung |
| --- | --- |
| [Kết nối ChatGPT từng bước](connections/chatgpt-setup.md) | OpenAI Tunnel, API key, Cloudflare Named, OAuth, khai báo MCP server trên ChatGPT |
| [Tổng quan](connections/overview.md) | Chọn transport và phương thức xác thực |
| [Local HTTP](connections/local-http.md) | Endpoint loopback, phiên bản giao thức, bảo mật listener |
| [OpenAI Secure MCP Tunnel](connections/openai-tunnel.md) | Kết nối OpenAI outbound |
| [Cloudflare Tunnels](connections/cloudflare.md) | Connector Named/Quick nhúng, Access và OAuth |
| [OAuth](connections/oauth.md) | OAuth 2.1, consent, scopes, thu hồi quyền |

## Tích hợp

| Tài liệu | Nội dung |
| --- | --- |
| [Telegram](integrations/telegram.md) | Chat bot riêng tư: thiết lập BotFather, ghép đôi một mã với Approve/Deny cục bộ, vai trò và quyền, quyền riêng tư của thông báo, đổi token, khắc phục sự cố |

## Khái niệm

| Tài liệu | Nội dung |
| --- | --- |
| [Kiến trúc](concepts/architecture.md) | Thành phần, luồng xử lý, giao thức và quyết định thiết kế |
| [Điều phối](concepts/coordination.md) | Một workspace active, lease, chuyển giao, phục hồi |
| [Multi-root workspace](concepts/multi-root.md) | Root id, chọn thư mục, đổi thư mục, đường dẫn và project store theo từng thư mục |
| [Bảo mật](concepts/security.md) | Threat model, trust boundary và rủi ro còn lại |

## Tham khảo

| Tài liệu | Nội dung |
| --- | --- |
| [Cấu hình](reference/configuration.md) | Settings, biến môi trường và lệnh |
| [Tools](reference/tools.md) | Danh mục công cụ, nhóm quyền và approval |
| [Chế độ MCP](reference/mcp-modes.md) | Code mode (`search` + `execute`) và direct mode, chuyển chế độ, hợp đồng hai tool, chuyển từ `eval` |
| [Resources](reference/resources.md) | Tài nguyên chỉ đọc với URI `codemcp://` |
| [Prompts và Help](reference/prompts.md) | MCP workflow prompts và help guides |
| [Execute](reference/eval.md) | Kernel Python/JS/TS, quyền, trạng thái và output |
| [File định nghĩa capability](reference/capability-config.md) | `mcp.json`, file tin cậy và lockfile, định dạng rule, prompt, agent, công cụ tùy chỉnh, workflow, profile và bundle |
| [Python Eval](reference/eval-python.md) | Chi tiết môi trường Python |
| [Bun Eval](reference/eval-bun.md) | Chi tiết môi trường JavaScript/TypeScript |
| [Storage](reference/storage.md) | Dữ liệu, nâng cấp, sao lưu và khôi phục |

## Phát triển

| Tài liệu | Nội dung |
| --- | --- |
| [Build và kiểm thử](development/building-and-testing.md) | Toolchain, script, các lớp test |
| [Phát hành](development/releasing.md) | Đóng gói, CI, Marketplace và Open VSX |
| [Tương thích](development/compatibility.md) | Editor, host, hệ điều hành, các bài test |
| [Viết prompt](development/prompts.md) | Tool descriptions, guides và workflow prompts |
| [Native UX](development/native-ux.md) | Thông báo, webview, Quick Pick và Input Box |
| [Embedded Shell](development/shell-engine.md) | Bash engine nhúng, compatibility và output filters |
| [Hạ tầng capability](development/capability-infrastructure.md) | Server MCP upstream và file định nghĩa: quyết định, phần chưa hỗ trợ, quay lại, rủi ro |
| [Nguồn upstream](development/upstream-sources.md) | Thành phần bên thứ ba và giấy phép |

Giấy phép và thông báo: [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md). Lịch sử phát hành: [CHANGELOG.md](../../CHANGELOG.md).

> Tài liệu tiếng Anh được duy trì song song tại [docs/README.md](../README.md). Các tên tool, setting, flag, API, URL, lỗi và ví dụ code giữ nguyên để tránh sai lệch kỹ thuật.
