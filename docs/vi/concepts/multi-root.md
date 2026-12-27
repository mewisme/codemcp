# Workspace nhiều thư mục gốc (multi-root)

Một window VS Code là một workspace, dù có bao nhiêu thư mục. CodeMCP activate cả window; mỗi lời gọi nhắm vào một thư mục trong đó.

## Root id

`workspace_info` liệt kê từng thư mục với `index`, `name`, `uri` và `id` (`r1:…`), kèm `rootTopology` (`t1:…`) là token của thứ tự thư mục hiện tại.

- `id` đi theo thư mục qua các lần đổi thứ tự. Thư mục bị di chuyển hoặc đổi tên là một root khác.
- `index` là vị trí trong danh sách và thay đổi khi thêm, bớt hoặc đổi thứ tự thư mục.

## Chọn root

Tool nhận `root` cũng nhận `rootId` và `rootTopology`.

| Lời gọi | Một thư mục | Nhiều thư mục |
|---|---|---|
| Đọc, không chọn | thư mục đó | thư mục 0 |
| Ghi, execute hoặc control, không chọn | thư mục đó | bị từ chối (`InvalidRequest`) |
| `rootId` | thư mục đó | thư mục đó |
| Chỉ `root`, đọc | thư mục đó | thư mục ở index đó |
| Chỉ `root`, ghi, execute hoặc control | thư mục đó | bị từ chối; thêm `rootTopology` hoặc dùng `rootId` |

`rootId` không tồn tại hoặc `rootTopology` đã cũ trả về `WorkspaceChanged`; hãy gọi lại `workspace_info`. `root` và `rootId` chỉ hai thư mục khác nhau trả về `InvalidRequest`.

Code chạy trong `execute` kế thừa thư mục của lời gọi `execute`. Vẫn có thể chỉ định thư mục khác, và lời gọi đó được phê duyệt riêng.

## Khi thư mục thay đổi lúc đang có việc chạy

Mỗi lời gọi gắn với danh sách thư mục lúc được tiếp nhận. Nếu thư mục thay đổi trước khi chạy, lời gọi thất bại và không có gì được thực thi; lời nhắc phê duyệt đang chờ bị thu hồi. Các bản ghi sống lâu hơn một lời gọi (session shell và eval, process, báo cáo test, commit plan, draft, thay đổi đã ghi, diff) giữ thư mục chứ không giữ index, và bị từ chối khi thư mục đó đã đóng. Commit plan và draft không bao giờ áp dụng vào checkout khác, kể cả khi nội dung giống hệt.

Thêm hoặc bớt thư mục vẫn đổi workspace identity và kết thúc activation như trước.

## Thư mục lồng nhau

Khi thư mục này chứa thư mục kia, kết quả được tính tương đối theo thư mục bạn hỏi. Khi CodeMCP phải tự chọn (ví dụ vị trí từ LSP), thư mục trong cùng được chọn. Path policy của managed agent phải cho phép file ở mọi thư mục chứa nó.

## Managed agent: đường dẫn theo từng thư mục

`policy.paths` nhận thêm `roots`, khóa là root id hoặc tên thư mục chỉ có một thư mục mang:

```json
{
  "deny": ["**/*.pem"],
  "roots": {
    "frontend": { "write": ["src/**"] },
    "backend": { "write": [] }
  }
}
```

Danh sách ở cấp trên cùng áp dụng cho mọi thư mục. Khi có `roots`, mỗi thư mục phải qua thêm mục của nó, và thư mục không có mục nào bị từ chối. Ràng buộc này chỉ áp cho file tool, không áp cho lệnh, test hay debugger.

## Project context, skill và MCP server

- `project_context` ghi tên thư mục cho từng nguồn và chia budget giữa các thư mục; `rootId` giới hạn về một thư mục.
- Tên project skill mà nhiều thư mục cùng có sẽ bị từ chối nếu không kèm `root` hoặc `rootId`.
- MCP server id trùng giữa các thư mục được gắn hậu tố suy ra từ đường dẫn thư mục, nên đổi thứ tự không làm alias chuyển sang project khác.
- `codemcp://git/roots/{rootId}/diff`, `/status` và `/commits/{sha}` đọc thư mục được chọn; Git resource không kèm root vẫn đọc thư mục 0.

## Store của workspace và của project

Mặc định memory và plan thuộc về workspace, tức tập thư mục đang mở. Mở riêng `A` rồi mở `A` cùng `B` là hai workspace với store tách biệt, không copy hay gộp dữ liệu.

Các tool `memory_*` và `plan_*` (trừ `plan_mode_enter`) nhận `project` là một root id. Khi đó chúng dùng store mà thư mục ấy có khi được mở một mình. Managed agent, quyền và credential vẫn thuộc workspace.
