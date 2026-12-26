# Các phương thức kết nối

**Ngôn ngữ:** [English](../../connections/overview.md) · **Tiếng Việt**.

CodeMCP không có listener luôn bật. Mỗi transport đều mặc định tắt và chỉ hoạt động khi bạn chủ động kích hoạt. Mọi kết nối cùng đi vào **một gateway dispatcher**, vì vậy đều chịu ràng buộc workspace, permission mode, approval và audit giống nhau.

| Transport | Hướng kết nối | Cách xác thực | Mục đích | Tài liệu |
| --- | --- | --- | --- | --- |
| Local HTTP | Chỉ loopback | System token mỗi lần chạy hoặc [token được quản lý](local-http.md#bearer-token) | MCP client trên cùng máy | [Local HTTP](local-http.md) |
| OpenAI Secure MCP Tunnel | Chỉ kết nối đi ra | OpenAI API key trong SecretStorage + Tunnel ID | ChatGPT/OpenAI client | [OpenAI Tunnel](openai-tunnel.md) |
| Cloudflare Named Tunnel | Public hostname | Gateway kiểm tra Cloudflare Access JWT và danh sách caller, **hoặc** OAuth (`authMode: oauth`) | Client từ xa trên hostname cố định | [Cloudflare](cloudflare.md) |
| Cloudflare Quick Tunnel | URL công khai ngẫu nhiên | Bearer token theo lần chạy; tool chỉ đọc | Thử nghiệm; OAuth có thể dùng Quick Tunnel riêng khi chưa có Named | [Cloudflare](cloudflare.md), [OAuth](oauth.md) |

[OAuth 2.1](oauth.md) dành cho ChatGPT/Claude và các hosted client sử dụng trang consent trong editor. Quyền được giới hạn theo nhóm tool và có thể thu hồi ngay.

API key và tunnel token phải nhập qua giao diện lưu bí mật của VS Code, **không** ghi vào settings, logs hoặc diagnostics ([lưu trữ](../reference/storage.md)). Xem [tham khảo cấu hình](../reference/configuration.md), [danh mục công cụ](../reference/tools.md) và [bảo mật](../concepts/security.md) để hiểu các quyền áp dụng cho từng kết nối.

Để cài đặt bằng cách nhập từng trường, xem [Hướng dẫn kết nối ChatGPT](chatgpt-setup.md).