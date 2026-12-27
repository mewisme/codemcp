# Prompts và Help

**Ngôn ngữ:** [English](../../reference/prompts.md) · **Tiếng Việt**.

Mô tả trong `tools/list` được cố ý viết ngắn: tool làm gì, có thể thay đổi điều gì và giới hạn ảnh hưởng cách gọi. Chi tiết được đưa vào **Help guide** theo nhu cầu; một số **workflow prompt** cho người dùng chọn mẫu yêu cầu có sẵn. Đây **không phải system prompt**: CodeMCP là MCP server, không kiểm soát model context của client và không tự inject instruction. Client có thể bỏ qua mọi guide/prompt mà tools vẫn chạy.

Mọi nội dung được lấy từ `prompts/`, embed trong gateway/extension khi build, không cần Internet, Bun hay Python. Xem [Hướng dẫn viết prompt](../development/prompts.md).

## Help guides (`codemcp://help/<id>`)

Các guide Markdown dùng `codemcp://help/index` làm mục lục.

| Cách đọc | Hoạt động |
| --- | --- |
| MCP `resources/list` / `resources/read` | Mỗi guide là resource đã đăng ký (`text/markdown`), dùng template `codemcp://help/{+topic}`; không có wildcard cho URI tùy ý. URI lạ/sai bị từ chối (`-32602` hoặc `-32002` với legacy); cần scope `read` |
| `resource_read` (`uri`, `offset`, `maxBytes`) | Đọc guide theo page UTF-8, trả `checksum`, `nextOffset`; `resource_list` liệt kê resource shape ([Resources](resources.md)) |

Guide tĩnh được embed trong gateway, có thể đọc khi không có workspace. Riêng `codemcp://help/status` tạo **động** từ thông tin workspace host xác nhận tại thời điểm đọc (Trust, local/remote, native module/features, khả năng lưu output, trạng thái Python/Bun eval). Trạng thái này nêu nguyên nhân unavailable nhưng **không liệt kê permission** vì credential/scope được gateway quyết định qua `tools/list`. Đọc không cài hoặc tải thứ gì. Không có active workspace → `NotActive`.

Descriptions và guide trả cho AI **bằng tiếng Anh theo thiết kế**; chúng khác bộ tài liệu tiếng Việt dành cho người đọc tại đây.

| Guide ID | Nội dung |
| --- | --- |
| `index` | Bản đồ guide |
| `status` | Host hiện có thể làm gì |
| `context/overview`, `context/skills`, `context/resources` | Context, skill, resource references |
| `operations/lifecycle` | Operation lâu dài, ID, cancel, lỗi |
| `code/navigation`, `ast/search`, `files/editing` | Search, symbol, AST pattern, lựa chọn edit tool |
| `git/draft`, `git/selective-commit`, `git/conflicts`, `review/overview`, `experiments/overview` | Provenance, selective commit, conflict, review, experiment |
| `processes/commands`, `processes/tests`, `debug/overview` | Command, test, debug |
| `execute/overview`, `execute/python`, `execute/bun`, `execute/tools`, `execute/jobs` | Kernel và helper |
| `subagent/overview`, `subagent/model` | Subagent: khởi động và theo dõi lượt chạy, chọn model |
| `browser/safety`, `memory/provenance` | Browser, memory |

## Workflow prompts (`prompts/list`, `prompts/get`)

MCP prompt là template **do người dùng lựa chọn**, thường xuất hiện dưới dạng slash command ở client. Chọn prompt chỉ gửi text cho model: **không chạy tool, không đọc workspace, không khởi động subagent, không cấp quyền**.

| Prompt | Arguments | Yêu cầu model |
| --- | --- | --- |
| `analyze_workspace` | `question` | Định hướng bằng `project_context` và đọc có mục tiêu |
| `audit_security` | `focus` | Rà soát lỗi bảo mật phổ biến read-only, báo file và dòng |
| `coordinate_review` | `scope` | Lên kế hoạch review độc lập và kiểm tra phát hiện |
| `debug_issue` | `problem` (bắt buộc), `entry` | Tái hiện với debugger, tìm nguyên nhân |
| `investigate_failure` | `failure` (bắt buộc), `area` | Tái hiện command/test thất bại |
| `investigate_symbol` | `symbol` (bắt buộc), `area` | Tìm định nghĩa, sử dụng, phụ thuộc |
| `plan` | `task` (bắt buộc) | Lập plan cho một việc kèm ledger, gửi để người dùng duyệt rồi dừng (xem `codemcp://help/plans/workflow`) |
| `review_changes` | `focus` | Review thay đổi chưa commit bằng static checks |
| `run_analysis` | `question` (bắt buộc), `data` | Phân tích qua `execute` cells |
| `selective_commit` | `message`, `scope` | Lập commit có chọn lọc, chỉ commit khi người dùng yêu cầu |

**Quy tắc do dispatcher `crates/mcp` kiểm tra cả ở modern/legacy:**

- Argument là **untrusted string**; tên phải khai báo, trường bắt buộc phải có, mỗi giá trị tối đa 4 KiB, tổng tối đa 16 KiB; vi phạm `-32602`. Value được quote/escape (quote, backslash, control/Bidi/ANSI, `<`, `>`, backtick, brace) để không tự thêm dòng hoặc bị coi là template syntax.
- Capability `prompts: {"listChanged":false}` được công bố vì danh sách cố định cho mỗi release. Không có cursor (truyền `cursor` → `-32602`). Credential thiếu scope `read` thấy list rỗng, `prompts/get` trả `-32603 Forbidden`.
- Modern `2026-07-28` trả `resultType:"complete"`, `ttlMs`, `cacheScope:"private"`; `prompts/get` mirror `Mcp-Name`, request mirror `Mcp-Method`. `tools/list`/`resources/list`/`resources/templates/list`/`resources/read` dùng cùng cache hints. Legacy `2024-11-05`–`2025-11-25` dùng initialize session và không có các field này.
- Prompt **không phải ranh giới ủy quyền**. Dù prompt nói lệnh an toàn, tool call vẫn qua scopes, permission mode và approvals.

## Không cung cấp

Không inject system prompt, không tự chọn prompt thay client, không có prompt riêng cho từng tool, không có built-in prompt chỉnh được bởi người dùng, không nhận template ngoài từ remote/workspace (AGENTS.md/skill là dữ liệu có độ tin cậy thấp hơn), và không có guide hứa hẹn tool/runtime/helper chưa tồn tại.