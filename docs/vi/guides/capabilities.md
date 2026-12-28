# Năng lực (Capabilities)

**Ngôn ngữ:** [English](../../guides/capabilities.md) · Tiếng Việt.

Năng lực là những gì bạn thêm vào CodeMCP bằng tệp: máy chủ MCP upstream, cùng rule, prompt, agent, công cụ, quy trình,
hồ sơ, gói và skill. Trang **Năng lực** trong Control Center cho biết đã tìm thấy gì, từ đâu, và vì sao thứ nào đó không
được dùng. Thêm định nghĩa không bao giờ cấp thêm quyền: mọi lệnh gọi vẫn đi qua chế độ quyền và phê duyệt.

## Nơi đặt định nghĩa

| Phạm vi | Thư mục | Dành cho |
| --- | --- | --- |
| Toàn cục | `~/.cm/` (hoặc `CODEMCP_CONFIG_DIR`) | bạn, ở mọi workspace |
| Dự án | `<root>/.agents/` | cả nhóm, được commit |
| Riêng của dự án | `<root>/.cm/` | bạn, trong dự án này; **Loại .cm khỏi Git** giữ nó ngoài commit |

Phạm vi cao hơn (riêng của dự án, rồi dự án, rồi toàn cục) thay thế trọn định nghĩa cùng tên. Mỗi thư mục có thể chứa
`mcp.json`, `capabilities.json` (cài đặt), `capabilities.lock.json`, và `rules/`, `prompts/`, `agents/`, `tools/`,
`workflows/`, `profiles/`, `bundles/`, `skills/`. Trường lạ và khóa JSON trùng là lỗi, hiện ở tab **Chẩn đoán**. Những gì
chạy được từ tệp của dự án chỉ dùng trong workspace VS Code đã tin cậy.

## Máy chủ MCP upstream

```json
{"schemaVersion": 1, "servers": {
  "docs": {"transport": "stdio", "command": "npx", "args": ["-y", "docs-mcp@1.0.0"]},
  "remote": {"transport": "streamableHttp", "url": "https://example.com/mcp", "auth": {"type": "oauth", "credentialRef": "work"}}
}}
```

CodeMCP chỉ nói MCP `2026-07-28`; máy chủ cũ hơn bị báo là không tương thích. `auth` là `none`, `bearer`, `header`,
`env` hoặc `oauth`. Tệp chỉ chứa tham chiếu (`credentialRef`), không bao giờ chứa bí mật.

1. **Thêm** hoặc **Nhập** máy chủ, hoặc tìm bằng **Tìm trong registry**. Thêm và sửa máy chủ diễn ra trong một
   [tab trình sửa biểu mẫu](editor-ui.md#tab-trình-sửa-biểu-mẫu); **Xem lại thay đổi** hiện diff của tệp trước khi ghi, và lưu không
   bao giờ tin cậy, kết nối hay chạy máy chủ.
2. **Xem lại và tin cậy**: hiện đúng lệnh hoặc URL và digest của định nghĩa. Mọi thay đổi đều cần tin cậy lại.
3. Đặt thông tin xác thực hoặc **Cấp quyền**. Với OAuth, trình duyệt mở trang của nhà cấp quyền; sau khi đồng ý, chép địa
   chỉ trình duyệt được chuyển về (bản thân trang đó không tải được) rồi dán vào trình soạn thảo. **Đăng xuất** thu hồi quyền
   khi máy chủ hỗ trợ và xoá token.
4. **Kết nối**. Công cụ hiện với ứng dụng MCP là `mcp__<server>_<tool>` và cần phê duyệt, trừ khi bạn ở Full Control.

Máy chủ đã kết nối nhưng không còn liên lạc được, hoặc đã ngừng gửi thông báo thay đổi, được hiện là suy giảm kèm lý do.
CodeMCP tiếp tục thử, kể cả ở địa chỉ mới của máy chủ, và hiện lại là sẵn sàng khi máy chủ trả lời. Lệnh gọi đã lỗi không
bao giờ được lặp lại. Phiên đăng nhập hết hạn được tự làm mới; bạn chỉ phải cấp quyền lại khi không làm mới được.

Bí mật và token nằm trong kho bí mật của trình soạn thảo, gắn với đúng máy chủ đã nhập cho nó, và chỉ gửi tới gateway của
bạn (giữ trong bộ nhớ). Chi tiết máy chủ hiện prompt, tài nguyên, mục trong lockfile và định danh để chép.

## Các tệp ngoài máy chủ

| Loại | Tệp | Tác dụng |
| --- | --- | --- |
| Rule | `rules/<tên>.md` | thêm vào chỉ dẫn dự án mà `project_context` trả về, ghi rõ nguồn |
| Prompt | `prompts/<tên>.md` | prompt MCP, thay `{{tham_số}}` |
| Agent | `agents/<tên>.json` | `subagent_start` với `agent: "<tên>"`: prompt của định nghĩa đứng trước task; scope và profile của nó chỉ thu hẹp lượt chạy ([Subagent](subagent.md)) |
| Công cụ | `tools/<tên>.json` | `custom__<tên>`: một lệnh gọi công cụ có sẵn, vẫn qua kiểm soát |
| Quy trình | `workflows/<tên>.json` | `workflow__<tên>`: vài lệnh gọi theo thứ tự, vẫn qua kiểm soát |
| Hồ sơ | `profiles/<tên>.json` | thu hẹp công cụ, skill, prompt, rule đang dùng; không bao giờ thêm hay cho phép gì |
| Gói | `bundles/<tên>.json` | tệp định nghĩa và máy chủ để xem trước rồi ghi vào một phạm vi |

Công cụ và quy trình của dự án chỉ chạy sau khi bạn tin cậy. Chọn hồ sơ đang dùng bằng **Chọn hồ sơ**, hoặc đặt
`defaultProfile` trong `settings` của `capabilities.json`. Lựa chọn được nhớ theo từng workspace; khi dự án đổi định nghĩa mà
tên đã chọn chỉ tới, [chỉ còn các công cụ cố định](../reference/capability-config.md#profile) cho tới khi bạn chọn lại. Danh sách `include` không có
`execute` sẽ chặn cả việc chạy code, còn `capabilities.json` không đọc được thì chỉ còn các công cụ cố định (`search`, `execute`, `wait` và `workspace_info`). Nội dung rule là dữ liệu từ tệp: không đổi được chính sách công cụ
hay quyền. Skill theo [Memory và skill](memory-and-skills.md); `.cm/skills` và `~/.cm/skills` cũng được đọc.

## Tìm công cụ, và khi tắt Capabilities

**Tools & resources** lọc theo từ khóa, nguồn gốc và khả năng hiển thị, chia thành trang; công cụ bị profile ẩn có liên kết
tới profile đó. Danh sách mục cần xử lý ở **Overview** cũng được phân trang.

Khi `codemcp.capabilities.enabled` tắt, CodeMCP chỉ cung cấp công cụ có sẵn; server và định nghĩa đã lưu không được liệt kê
hay nạp, trang có nút **Mở cài đặt**. Bạn vẫn **Add**, **Import** và sửa được: chỉ ghi tệp. Không gì được khởi động cho đến
khi bật cài đặt; tệp, tin cậy và thông tin xác thực được giữ nguyên. Nếu cài đặt, lockfile hoặc độ tin cậy của server thay
đổi trong lúc bạn đang xem lại thay đổi, hãy kiểm tra lại tác động rồi xác nhận lại.

## Khi có gì không chạy

Tab **Chẩn đoán** liệt kê lỗi tệp, lockfile không khớp và lỗi thông tin xác thực; **Lịch sử gọi** mở các lệnh gọi đã ghi
cùng kết quả. Máy chủ không kết nối được hiện trạng thái và lý do trong chi tiết.
