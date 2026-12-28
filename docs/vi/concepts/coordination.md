# Điều phối: mỗi máy chỉ có một workspace đang hoạt động

**Ngôn ngữ:** [English](../../concepts/coordination.md) · **Tiếng Việt**.

Mỗi máy local chạy một gateway duy nhất (OS file lock `owner.lock` trong thư mục state theo user) và lưu lease bằng SQLite. Tối đa một cửa sổ giữ lease; trạng thái `none` hoàn toàn hợp lệ. Việc focus, reload hoặc restore cửa sổ **không tự kích hoạt** workspace.

## Bất biến đã kiểm thử

1. Tối đa một lease `active`; quá trình audit các grant đã lưu không phát hiện lease chồng lấn.
2. `generation` tăng đơn điệu, tồn tại qua restart, và sau mất database được khởi tạo cao hơn mọi giá trị từng dùng.
3. Gateway tại admission, UI window và workspace host lúc execution đều kiểm tra lại window ID, workspace identity và generation. Lời gọi stale trả `NotActive` / `WorkspaceChanged` và **không chuyển** sang workspace mới.
4. Operation ID chỉ sử dụng một lần. Sau gateway restart, thao tác có tác dụng phụ còn dang dở được đánh dấu `unknown`, không replay.
5. Trạng thái `blocked` chỉ thoát nhờ thao tác reconcile rõ ràng. Hệ thống không dùng wall-clock để xác định thứ tự.

## Trạng thái và chuyển đổi

| Từ | Sự kiện | Sang |
| --- | --- | --- |
| `none` | activate | `active`, tăng generation |
| `active` | cửa sổ khác activate; không có effectful call | `active` của cửa sổ mới |
| `active` | cửa sổ khác activate; có effectful call | `transferring`; đợi hoàn thành rồi handoff, hết deadline → `blocked` |
| `active` / `transferring` | holder mất kết nối; không có effectful call | `none` |
| `active` / `transferring` | holder hoặc workspace host mất kết nối khi có effectful call | `blocked` |
| `active` | holder đổi workspace folders | `none` (hoặc `blocked` nếu còn effectful call) |
| `blocked` | reconcile | `none` |
| `active` | reconcile | vẫn `active`; các thao tác chưa rõ kết quả không còn chặn |

Khi handoff, read-only call đang chạy bị cancel; effectful call (`write`, `execute`, `network`, `control`) được đợi hoàn tất. Trong lúc `transferring`, cửa sổ đang giữ lease vẫn giữ generation: kết nối MCP server, browser session và agent của workspace còn mở cho đến khi lease thật sự rời đi. Lời gọi mới bị từ chối trong thời gian này, kể cả lời gọi từ cell `execute` hoặc agent còn đang chạy. Thời gian chờ tối đa là 2 phút (`codemcp.timeouts.waitSeconds`), sau đó workspace chuyển sang `blocked`. Lệnh gọi không bị dừng: nó chạy đến khi xong hoặc hết timeout riêng, vẫn trả kết quả, và có thể dừng ở trang Operations của cửa sổ đang chạy nó. Reconcile kết thúc lease và dừng những gì còn chạy. Nếu gateway dừng khi handoff đang chờ, handoff có deadline mới sau khi gateway chạy lại.

## Phục hồi

`blocked` nghĩa là một lệnh có thể vẫn đang chạy. CodeMCP không thể xác minh hoặc tự chấm dứt mọi process ở máy remote. Kiểm tra terminal và process thực tế, rồi chạy **CodeMCP: Reconcile Blocked Workspace**: giao diện liệt kê thao tác chưa biết kết quả và yêu cầu xác nhận đã kiểm tra. Gateway từ chối nếu thiếu `acknowledged: true`. Database lỗi được đổi tên thành `coordinator.db.corrupt-<time>` và tạo mới với generation lớn hơn.

Workspace đang hoạt động cũng có thể có thao tác chưa rõ kết quả: một lệnh gọi quá thời hạn, hoặc lệnh đang chạy khi gateway bị thay thế. Chúng ngăn việc giải phóng workspace. Cùng lệnh trên xóa chúng sau khi bạn xác nhận đã kiểm tra; workspace vẫn hoạt động và các lệnh gọi còn đang chạy không bị ảnh hưởng.

Khi gateway kết thúc (cửa sổ đã khởi động nó đóng hoặc tải lại, bị crash, hoặc **Khởi động lại Gateway**), các cửa sổ khác khởi động gateway mới và workspace đang hoạt động giữ nguyên lease. Tiến trình, phiên debug và kernel do nó khởi chạy vẫn chạy trong lúc đó; không lệnh gọi mới nào được chạy cho đến khi cửa sổ kết nối lại. Chúng bị dừng nếu lúc đó lease không còn, hoặc nếu sau 20 giây vẫn chưa có gateway. Câu trả lời của lệnh gọi đang chạy bị mất nên kết quả của nó là chưa rõ.

**Khởi động lại Gateway** dùng được từ mọi cửa sổ. Cửa sổ không khởi động gateway sẽ yêu cầu gateway kết thúc và giữ kết nối cho đến lúc đó. Các cửa sổ chạy phiên bản CodeMCP khác nhau không dùng chung gateway được: cửa sổ không khớp báo điều đó, cứ 15 giây kiểm tra xem gateway kia đã hết chưa, và tự kết nối khi các cửa sổ của phiên bản kia được tải lại hoặc đóng.

Việc chuyển sang cửa sổ khác sẽ hỏi trước và nêu tên những gì còn đang chạy ở cửa sổ đang hoạt động. Các lệnh gọi công cụ được chờ như mô tả ở trên; tiến trình, phiên debug, kernel, phiên trình duyệt và lượt chạy subagent kết thúc khi chuyển.

## Deactivate và dừng công việc

Giải phóng lease không âm thầm giết công việc. `coordinator.deactivate` bị từ chối nếu còn process, test, debug, browser session, kernel và cell `execute` hoặc effectful call thuộc MCP. Trang **Operations** và lệnh Deactivate liệt kê chúng cùng caller, thời gian, trạng thái và khả năng dừng.

**Stop eligible & Deactivate** sẽ chặn tiếp nhận effectful call mới, dừng những tác vụ có thể dừng, đợi owner xác nhận rồi mới giải phóng lease. Thao tác có kết quả `unknown` không bị tự xóa. Xem [Quyền và thao tác](../guides/permissions-and-operations.md) để biết failure matrix và state machine.

## Transport

- **Windows:** named pipe với DACL chỉ cho user hiện tại; từ chối remote client.
- **Unix:** Unix socket quyền `0600` trong thư mục `0700` và kiểm tra peer UID.
- Frame NDJSON tối đa **1 MiB**; frame đầu tiên phải là `auth` dùng token của lần chạy từ `endpoint.json` (chỉ owner đọc được), component và protocol version khớp.
- Không mở TCP listener cho IPC.

## Phạm vi

Tính độc quyền áp dụng trong **một máy client local**. Hai máy khác nhau cùng kết nối đến một remote host không tự động được điều phối với nhau.