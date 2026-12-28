# Telemetry và báo cáo hỗ trợ

CodeMCP có thể gửi số liệu sử dụng và lỗi ẩn danh cho nhà phát triển, và có thể dựng một báo cáo hỗ trợ để bạn đọc trước khi gửi. Cả hai đều tắt hoặc thủ công cho đến khi bạn tự làm.

## Telemetry (mặc định tắt)

- **Cài đặt:** `codemcp.telemetry.enabled` (mặc định `false`). Lần đầu một bản release có địa chỉ dịch vụ chạy, một hộp thoại hỏi có bật không. Từ chối hoặc đóng hộp thoại không đổi gì và không hỏi lại. Những gì xảy ra khi câu hỏi còn mở (gồm cả lần cài đầu tiên) chỉ được gửi nếu bạn đồng ý.
- **Hai công tắc:** `telemetry.telemetryLevel` của chính VS Code cũng phải cho phép. Tắt một trong hai thì không gửi gì.
- **Không có địa chỉ thì không gửi:** bản dev và CI không có địa chỉ dịch vụ nên không bao giờ gửi, dù cài đặt thế nào.
- **Một sự kiện chứa:** tên, phiên bản, hệ điều hành và kiến trúc, interface (`vscode`), kênh (`stable`/`insiders`), phiên bản editor và OS, nơi dự án nằm (`local`, `ssh`, `wsl`, `container`), mã phiên ngẫu nhiên, mã cài đặt ngẫu nhiên và một mã trong tập đóng. Không bao giờ có nội dung file, đường dẫn, tham số tool, URL, tên file/agent/task/memory, principal hay nội dung thông báo.
- **Tắt** thì gateway quên mã cài đặt ngay.

### Sự kiện

| Sự kiện | Khi nào | Trường thêm |
|---|---|---|
| `runtime.started` / `runtime.stopped` | Gateway bắt đầu đếm (bạn đã đồng ý) và khi thoát | `feature` = `local`, `ssh`, `wsl`, `container` |
| `operation.completed` | Một lần gọi tool kết thúc | `command` = tên tool, `feature` = nhóm (`read`, `write`, `execute`, `network`, `control`), `duration_ms`, `success`, `error_code` |
| `approval.requested` / `approval.resolved` | Hộp phê duyệt được hiện và trả lời (lần gọi đã có grant phiên không hiện) | `feature` = nhóm, `error_code` = `approval_denied` hoặc `timeout` khi không được cho phép |
| `install.completed` | Lần kích hoạt đầu tiên của một phiên bản | `feature` = nền tảng, ví dụ `win32-x64` |
| `integration.bootstrap.completed` | Workspace host trả lời lần đầu; cài trình duyệt kết thúc | `feature` = `native`, `bridge` hoặc `camoufox`, `error_code` khi lỗi |
| `background.completed` | Mất liên kết gateway hoặc workspace host; tunnel lên/xuống; lease bị blocked | `feature` = `gateway.reconnecting`, `gateway.failed`, `host.disconnected`, `tunnel.<named|quick|oauth_quick|openai>.<ready|connected|failed|auth_failed|retrying|reconnecting>` hoặc `lease.blocked` |
| `report.sent` | Một báo cáo hỗ trợ đã được gửi | `report_id` |

Mã lỗi: `invalid_input`, `not_found`, `conflict`, `unavailable`, `internal`, `cancelled`, `timeout`, `not_active`, `workspace_changed`, `approval_denied`, `unsupported`; mã khác thành `internal`.

Giới hạn: mỗi sự kiện khác nhau chỉ đếm một lần mỗi lần chạy gateway (nên `operation.completed` mang lần thành công đầu và lần lỗi đầu của từng tool, không phải mọi lần gọi), tối đa 100 sự kiện mỗi lần chạy, không hàng đợi, không retry.

## Báo cáo hỗ trợ

Chạy **CodeMCP: Gửi báo cáo hỗ trợ...** từ Command Palette.

1. Bạn có thể gõ điều gì đã xảy ra; nó nằm trong báo cáo. 2000 byte đầu được giữ, tức ít hơn 2000 ký tự với chữ có dấu hoặc không phải Latinh.
2. Gateway dựng báo cáo và mở đầy đủ trong editor: `manifest.json`, `calls.json` (số đếm theo kết quả và 200 lần gọi gần nhất: thời gian, tool, nhóm, phê duyệt, chế độ, kết quả, thời lượng) và `events.txt`.
3. Hộp thoại hỏi **Gửi** hay **Lưu...** file zip. Hủy thì không làm gì. Gửi chỉ có ở bản có địa chỉ báo cáo; Lưu luôn dùng được và ghi đúng các byte sẽ được gửi.

Báo cáo không chứa nội dung file, đường dẫn, tham số tool, URL, principal, operation id, fingerprint tham số, tên agent hay bí mật. Chỉ gửi một lần sau khi bạn chọn Gửi, dù telemetry bật hay tắt.

## Cho người bảo trì

Bản release đọc `CODEMCP_TELEMETRY_URL` và `CODEMCP_DIAGNOSTICS_URL` (repository secrets) lúc biên dịch. Sự kiện gửi `POST {url}/v1/products/codemcp/events`, báo cáo `POST {url}/v1/products/codemcp/reports`. Sản phẩm Go dùng cùng product id, nên mọi truy vấn cho extension này phải lọc `interface=vscode`.
