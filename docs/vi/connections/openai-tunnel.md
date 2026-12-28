# OpenAI Secure MCP Tunnel

**Ngôn ngữ:** [English](../../connections/openai-tunnel.md) · **Tiếng Việt**.

CodeMCP kết nối Rust gateway với **OpenAI Secure MCP Tunnel**, để ChatGPT/OpenAI client gọi chung các MCP tool như client local. Connector Rust nằm trong `crates/openai-tunnel` và **không cần binary tunnel bên ngoài**. CodeMCP không tự tạo Tunnel ID/API key: bạn phải có sẵn từ OpenAI.

## Thiết lập

1. Truy cập [OpenAI Tunnels](https://platform.openai.com/settings/organization/tunnels), tạo/chọn tunnel và sao chép **Tunnel ID**. Tạo [API key](https://platform.openai.com/settings/organization/api-keys) có quyền **Tunnels Read + Use**. Xem [hướng dẫn từng bước](chatgpt-setup.md#1-cách-a--openai-secure-mcp-tunnel).
2. Trong **Control Center → Connections → OpenAI**, hoặc chạy **CodeMCP: OpenAI Tunnel: Set ID and API Key…**, nhập ID và key. Tunnel ID lưu tại setting `codemcp.openai.tunnelId`; key chỉ lưu trong SecretStorage của editor.
3. Bật `codemcp.openai.enabled` hoặc lệnh Enable (đây là setting của người dùng; `.vscode/settings.json` của workspace không đổi được); chọn **CodeMCP: OpenAI Tunnel: Test Connection**. Kết quả có thể là `connected` hoặc `credentials rejected`. Có thể tắt bằng Disable.

Cây trạng thái phân biệt `connected`, `reconnecting` (kèm loại lỗi khái quát và thời điểm thử lại), `credentials rejected` và lý do tunnel không chạy.

## Cách hoạt động

- **Gateway sở hữu kết nối:** tunnel vẫn duy trì khi chuyển VS Code window và dùng cùng dispatcher với local listener. Sau khi bạn kích hoạt workspace khác, client được báo: kết quả đọc kèm ghi chú, và lời gọi thay đổi đầu tiên bị trả lại một lần với `WorkspaceChanged` mà không chạy. Window gửi key đến gateway chỉ qua IPC đã xác thực; gateway giữ trong RAM, không ghi ra disk, log hoặc trạng thái trả về. Sau khi gateway restart, UI gửi lại key.
- **Không tự kích hoạt workspace:** tunnel vẫn có thể connected dù không có workspace active; lúc này tool trả `NotActive`. Mỗi cuộc gọi ràng buộc với workspace tại thời điểm được chấp nhận; workspace thay đổi trong lúc chạy làm lời gọi thất bại, không tự chuyển sang workspace khác.
- **Wire protocol:** `2026-08-25`, nguồn cố định tại `crates/openai-tunnel/fixtures/SOURCE.md`. Header `X-Tunnel-MCP-Server-Info` công bố kênh `main` duy nhất, `stateless` cho request hiện đại và `proc_affinity` cho phiên legacy được giữ trong gateway. Không công bố `wrong-cluster-v1` và `trace-context-v1` vì chưa triển khai.
- **Deadline:** `response_timeout` bắt đầu từ lúc monotonic clock nhận poll response. Công việc quá hạn bị bỏ mà không gửi response; nếu quá hạn trong khi tool chạy, tool và response bị hủy. Timeout sai định dạng mặc định thành không deadline theo giao thức.
- **Retry:** poll và response POST sử dụng exponential backoff kèm jitter, tôn trọng `Retry-After`. Retry response POST giữ nguyên body; `404` là kết thúc hẳn request. Request ID được gửi lại, kể cả sau khi kết nối lại, không bị thực thi hai lần trong suốt một lần chạy của gateway (gateway khởi động lại thì không còn nhớ). Kết quả bị dịch vụ từ chối vì quá lớn hoặc không hợp lệ được thay bằng một lỗi ngắn báo rằng lệnh gọi có thể đã có hiệu lực. Tối đa tám lệnh gọi chạy cùng lúc; lệnh hủy và kết thúc session không phải chờ chúng.
- **Tự kết nối lại:** tunnel tự kết thúc sẽ được gateway khởi động lại, không cần bấm **Reconnect**. `401`/`403` hiện `credentials rejected` (key có thể sai hoặc đã thu hồi) và gateway vẫn thử lại với cùng key: thời gian chờ tăng thêm 10 giây mỗi lần thất bại (10 s, 20 s, 30 s, ...) tối đa 5 phút, và tính lại từ đầu sau khi tunnel phục vụ ổn định 30 giây. Disable, xóa key hoặc lưu cấu hình mới sẽ dừng việc thử lại ngay.

## Trạng thái xác minh

Các contract test chạy với control-plane giả lập bằng script và kiểm tra payload theo OpenAPI schema upstream đã được vendor. Chưa có bài test thực tế với dịch vụ OpenAI trong repository do cần credential thật; **không nên xem mock test là xác minh kết nối end-to-end với OpenAI**.