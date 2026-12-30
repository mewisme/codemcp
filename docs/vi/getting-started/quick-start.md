# Bắt đầu nhanh

**Ngôn ngữ:** [English](../../getting-started/quick-start.md) · **Tiếng Việt**.

Hướng dẫn từ cài đặt mới đến lúc MCP client kết nối thành công. Thích xem hơn đọc? [Video Getting Started](https://youtu.be/dvyUQpAX8Hc) (8 phút 40 giây, tiếng Anh) đi qua đúng các bước này rồi dựng một tính năng.

## Chuẩn bị

- **Microsoft Visual Studio Code 1.82.0+** (Stable).
- Cài từ [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp) hoặc [Open VSX](https://open-vsx.org/extension/mewisme/codemcp). Ngoài ra có thể dùng file `codemcp-<version>-<platform>.vsix` (từ CI hoặc tự build theo [hướng dẫn](../development/building-and-testing.md) và [phát hành](../development/releasing.md)); VSIX độc lập chưa được ký mã.
- Với cửa sổ remote (WSL, SSH, Dev Container), cài **gói dành cho nền tảng remote** trên host remote.

## Cài đặt và kích hoạt

1. Cài qua Marketplace hoặc tải VSIX rồi dùng lệnh (sau đó reload cửa sổ):

   ```sh
   code --install-extension codemcp-<version>-<platform>.vsix
   ```

   Nếu tải VSIX riêng, xác minh SHA256 bằng `SHA256SUMS.txt` khi có. CodeMCP là một extension, không cần cài gateway hay native module riêng.
2. Mở folder và **Trust workspace**. Nếu chưa trust, extension chỉ hiển thị trạng thái.
3. Mở **CodeMCP** trong Activity Bar → **Activate Here**. Mỗi máy chỉ có một workspace active, kích hoạt ở window khác sẽ thực hiện handoff ([Điều phối](../concepts/coordination.md)).
4. Mở **Control Center** từ sidebar hoặc status bar. Trong **Overview**, gateway cần `Ready` và permission mode `Ask for Approval`.

## Kết nối client

Mặc định không có listener nào cho đến khi bật transport. Với client chạy cùng máy:

1. Vào **Control Center → Connections → Local MCP**, bật **Local MCP HTTP** (setting machine `codemcp.localHttp.enabled`, mặc định `false`). Khi bật tạo bearer token mới; tắt sẽ thu hồi token và session.
2. Chọn **Copy connection** rồi dán cấu hình vào MCP client. Endpoint là Streamable HTTP tại `http://127.0.0.1:<port>/mcp` với header `Authorization: Bearer <token>`.
3. Yêu cầu client đọc một file để kiểm tra. Read không hỏi xác nhận; write, command, network và control sẽ mở trang approval trong editor, hiển thị chính xác nội dung thực thi.

Với hosted client, xem [Các kết nối](../connections/overview.md) hoặc [ChatGPT — hướng dẫn từng bước](../connections/chatgpt-setup.md).

## Đọc tiếp

- [Quyền và thao tác](../guides/permissions-and-operations.md): ý nghĩa từng permission mode.
- [Giao diện editor](../guides/editor-ui.md): sidebar và Control Center.
- [Bảo mật](../concepts/security.md): phê duyệt bảo vệ điều gì và không bảo vệ điều gì.
- [Khắc phục sự cố](../troubleshooting.md).