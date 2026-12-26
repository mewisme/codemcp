# Native prompts và xác nhận trong VS Code

**Ngôn ngữ:** [English](../../development/native-ux.md) · **Tiếng Việt**.

Tài liệu này kiểm kê các lời gọi `showWarningMessage`, `showInformationMessage`, `showErrorMessage`, `showQuickPick` và `showInputBox` trong `extensions/codemcp/src`, cùng lý do chọn giao diện.

**Quy tắc:** quyết định làm thay đổi hoặc công khai dữ liệu phải là **hộp thoại xác nhận** (`confirmPick` tại `src/ui/flow-vscode.ts`). Tiêu đề là câu hỏi; phần detail nêu rõ điều sẽ/không xảy ra; hai nút là Cancel và nút xác nhận duy nhất; Escape/đóng bỏ qua không thực hiện. Câu hỏi nhiều đáp án vẫn là Quick Pick (`choosePick`, văn bản trong `src/ui/confirm-pick.ts`, Cancel cuối, `ignoreFocusOut` bật). Thông báo chỉ đưa ra kết quả vẫn là notification không modal. `{modal:true}` chỉ xuất hiện trong `src/ui/flow-vscode.ts` (`nativeDialogs`), và `test/native-ux.test.ts` bảo vệ điều này.

**Nơi hiển thị hộp thoại:** lệnh hoặc lần lưu form do trang Control Center khởi động (`ControlCenter.act`/`submit`) chạy trong `runWithSurface` (`src/ui/page-dialogs.ts`), nên `confirmPick` và `askInput` của nó được hỏi ngay trên trang bằng Radix `AlertDialog` (xác nhận) hoặc `Dialog` (nhập giá trị) phủ lên trang (`src/webview/control-center/page-dialog.tsx`). Host dựng và quyết định câu hỏi; trang chỉ trả lời một lần kèm id (`dialog.confirm`/`dialog.input`, giải mã ở `src/ui/dialog-types.ts`). Trang bị ẩn, tải lại hoặc đóng sẽ từ chối mọi hộp thoại đang mở. Cùng lệnh đó chạy từ Command Palette, status bar hoặc khi trang bị ẩn thì dùng modal và Input Box của editor.

**Ký hiệu:** **Kept** = thông báo không modal; **QP** = hộp thoại xác nhận (`confirmPick`, trước đây là Quick Pick); **Input** = nhập giá trị (`askInput`: Input Box, hoặc hộp thoại trên trang khi trang hỏi); **Native** = Quick Pick; **Page** = Webview riêng.

## `src/ui/activate.ts`

| Tác vụ | Cách hiển thị | Quy tắc và thông tin người dùng nhận |
| --- | --- | --- |
| Chọn backend/browser (`ui.pick`) | Native | Danh sách browser và trạng thái |
| Opt-in browser, consent, vị trí profile không an toàn (`ui.confirm`) | QP | Giải thích chương trình khởi chạy và nơi lưu profile |
| Thông báo browser `info`/`warn` | Kept | Chỉ báo kết quả |
| Reconcile hoặc đợi active window | Kept | Nêu lý do thao tác chưa xảy ra |
| Lỗi `run`/`attempt` | Kept | `could not <verb>: reason` |
| Chọn workspace | Native | Mỗi window một dòng; thay workspace chỉ sau confirmation |
| Chỉ window active được deactivate | Kept | Nêu kết quả |
| Chi tiết trạng thái | Kept | Giải thích trạng thái |
| Restart gateway | QP | Có thể gián đoạn request, token đổi, workspace không đổi; **Cancel** mặc định |
| Nhập Named Tunnel token | Input fallback | Command ưu tiên form Cloudflare Named trong Control Center; chỉ dùng password box khi webview lỗi |
| Start Quick Tunnel | QP | Giải thích URL/token công khai, quyền đọc file, không cam kết uptime |
| Không tìm thấy `cloudflaredPath` | Kept | Chỉ là thông báo lỗi trong code legacy |
| Quick Tunnel đã khởi động / Copy Token | Kept | URL và cách dùng token |
| Nhập OpenAI Tunnel ID/API key | Input | Hộp thoại che nội dung cho key; hỏi tunnel ID nếu chưa có |
| Copy Local MCP Connection | QP | Bearer token nhạy cảm và thay đổi sau restart |
| Bật Named Tunnel | QP | Giải thích việc công khai endpoint và Access policy |
| Thông báo kết quả chung | Kept | Không yêu cầu quyết định |
| Đóng tab form còn lại sau khi extension khởi động lại (`src/ui/editors/vscode.ts`) | Kept | Chỉ báo rằng bản nháp đã mất, không có gì được áp dụng |

## `src/ui/panels.ts`

| Tác vụ | Cách hiển thị | Ghi chú |
| --- | --- | --- |
| Lỗi lệnh trong `guard` | Kept | `could not <verb>: reason` |
| Provider flow mở login, Disconnect, Forget, Copy prompt, Paste reply, Start again, chat thông thường | QP | Cảnh báo dữ liệu bị Forget/Disconnect xóa; người dùng chủ động xác nhận |
| Provider `ui.choose` (Re-check / ordinary chat) | QP | Có lựa chọn Cancel |
| Paste reply / nhập message | Input | Nêu dữ liệu cần dán và cách bắt đầu chat mới |
| Provider `info`/`warn` | Kept | Chỉ báo kết quả |
| Chọn task/provider | Native | Danh sách từng lựa chọn |
| Không có task cần thao tác, diagnostics copied, thiếu reply, không có operation dừng được | Kept | Thông báo ngữ cảnh |
| Cancel chat task | QP | Tab đóng, không gửi gì đến provider và không undo hành động phía provider |
| Close all browser sessions | QP | Cảnh báo mọi tab do CodeMCP sở hữu sẽ bị đóng |
| Mở terminal, dọn terminal hoàn tất | Kept | Chỉ đóng terminal đã kết thúc/xác minh, không pin, không đang xem; **không dừng lệnh** |

## Execution logs (`src/ui/logs.ts` và `src/ui/log-viewer.ts`)

Mở từ Operations, Command Palette hoặc tài liệu `codemcp-log:` bên cạnh editor. Log là **bản sao output đã che secrets**, không phải thao tác làm thay đổi lệnh.

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Mở log không có ID | Native | Quick Pick các log mới nhất với loại/trạng thái/tuổi |
| Log trống, đã xóa hoặc hết hạn | Kept | Báo bản sao không còn, run không bị ảnh hưởng |
| Clear logs workspace/toàn bộ | Kept | Quick Pick chọn phạm vi; xóa bản sao hoặc làm trống log đang chạy, không chạm run/terminal |
| Lỗi thao tác log | Kept | Báo lý do |

## Call history (`src/ui/trace-vscode.ts`)

Mở từ [Activity](../guides/activity-and-call-history.md) hoặc Command Palette. Nội dung trace được mở chỉ đọc với URI `codemcp-trace:`; MCP client **không truy cập được**.

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Chọn capture mode, retention, storage limit | Native | Ba Quick Pick, thay setting chỉ áp dụng các cuộc gọi mới; secrets không bao giờ được cố ý lưu |
| Export history | Native | Giải thích nội dung export, cảnh báo redaction best-effort, chọn file qua Save Dialog; không upload |
| Clear history | QP | Quick Pick scope và xác nhận. Xóa các call đã hoàn tất, giữ call đang chạy, không stop process hay xóa file export |
| Kết quả/lỗi export, clear, settings, open trace | Kept | Hiển thị số call hoặc lý do thất bại |

## Runtimes & Assets (`src/ui/runtimes-flow.ts`)

Mở từ [Runtimes & Assets](../guides/runtimes-and-assets.md) và Command Palette; sử dụng chung các helper confirmation/notification.

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Reinstall Bun, Roll back, Clean up | QP | Nêu version được tải/kiểm tra, version được giữ, version xóa; Cancel mặc định |
| Stop hoặc Reset eval kernel | QP | Cảnh báo cell bị gián đoạn, biến mất, process kết thúc; **không undo file** |
| Retry, Cancel download | Kept | Chỉ ảnh hưởng download, không làm thay đổi bản đã cài |
| Thành công/từ chối | Kept | Chỉ báo `stopped` khi host xác nhận thật |

## `src/ui/help-guides.ts`

**Open help guide** (`codemcp.help.openGuide`) dùng Native Quick Pick hiển thị title/ID/summary; mở tài liệu `codemcp-help:` chỉ đọc, không cho thêm quyền hoặc ghi dữ liệu. ID không tồn tại → Kept notification nêu rõ.

## `src/ui/manage.ts`

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Lỗi lệnh | Kept | Nêu lý do |
| Memory list/actions, skills, task list | Native | Chọn action cụ thể; Delete là hành động riêng |
| Thêm/sửa memory | Input | Từ chối credentials, kiểm tra dữ liệu |
| Import memory | QP | Re-check và đánh dấu unverified, không sửa entry hiện có |
| Adopt memory | QP | Chỉ đọc database khác, thêm entry được chọn |
| Kết quả import/adopt | Kept | Báo số lượng |
| Cancel task từ danh sách | QP | Dừng chờ, không gửi dữ liệu tới provider |

## `src/ui/flow-vscode.ts` và `src/ui/approval-vscode.ts`

- Operations flow sử dụng Native Quick Pick, Cancel mặc định; `info`/`warn` chỉ báo kết quả.
- **Approval** (`ui.approve` khi policy là `ask`): mở ngay một **Webview Page** có theme, hiển thị chính xác command/code/content, ai gọi, chạy ở đâu và countdown; **không** có toast hay Quick Pick đứng trước. Escape/đóng trang = **Deny**. Quyết định tự động không mở trang.
- **Preview chỉ đọc:** `TextDocumentContentProvider` với `codemcp-approval:`, `showTextDocument` hoặc `vscode.diff` mở bên cạnh trang qua nút **Open in Editor / Open Diff**. Đóng preview không quyết định approval.
- **Refusal:** nếu không thể hiển thị toàn bộ yêu cầu hoặc mở page, Kept warning giải thích lý do.

## `src/ui/oauth-vscode.ts`

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Client yêu cầu kết nối OAuth | Page | Mở ngay, các request sau xếp hàng. Hiển thị identity, redirect, scopes, workspace, countdown. Deny được focus; Escape/đóng = Deny, không toast/Quick Pick trung gian |
| Không thể duyệt (workspace đổi, timeout, page lỗi) | Kept | Giải thích lý do và yêu cầu client thử lại |
| Nhập HTTPS public URL | Input | Chỉ nhận HTTPS origin, không tự publish |
| Tắt OAuth, đổi URL, No authentication, Revoke và Revoke all | QP | Cảnh báo client nào mất truy cập, Cancel mặc định |
| Danh sách client, pending consent, authentication mode | Native | Mỗi client có identity, scopes, thời gian |
| Kết quả và lỗi OAuth | Kept | Báo trạng thái |

## `src/ui/managed-vscode.ts`

Dùng lại Input/Quick Pick/notification helper của OAuth, thêm một progress notification; không có modal hay webview mới.

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Bật managed agents | QP | Hiển thị đầy đủ rủi ro điều khoản; Cancel mặc định, chỉ **I understand, enable** mới gửi `acknowledgeTerms` |
| Tắt/cancel managed agents | QP | Tắt tính năng không tự dừng agent đã chạy; cancel đóng tab, chỉ báo stopped khi gateway xác nhận |
| Connector name | Input | Giải thích công dụng của giá trị |
| Chọn browser/số agent/list agent | Native | Mỗi lựa chọn hiển thị state/attempt |
| Check readiness | Progress notification | Có thể mở Temporary Chat, **không gửi message**, thông báo quá trình kiểm tra |
| Thành công/từ chối | Kept | Phản ánh kết quả thật |

## Forms trong Control Center và native UI

Hầu hết cấu hình thông thường đã chuyển sang **Control Center forms** ([Editor UI](../guides/editor-ui.md)). Native prompt còn lại vì các lý do:

| Native prompt | Vì sao giữ |
| --- | --- |
| Confirm Quick Pick: bật Named Tunnel, browser installed, secret removal, Full Control, Quick Tunnel, copy connection, revoke, restart, forget sign-in, managed agents | Hành động công khai/xóa/thay đổi bảo mật cần xác nhận trong UI editor; Cancel mặc định thay vì để webview tự script |
| Managed agents Enable/Disable, Check readiness | Đồng ý điều khoản trong Native UI; readiness dùng progress |
| Permission mode | Chọn mode mới phải chủ động, tăng quyền có confirmation |
| OAuth Set HTTPS URL | Giữ Input Box hiện có với validation |
| Named token / OpenAI key / Telegram bot token | Secret được hỏi bằng hộp thoại che nội dung (trên trang hoặc Input Box), không phải field của form |
| Lệnh managed legacy | ID Command Palette giữ nguyên, nhưng Managed Agents page dùng form thay vì nhiều nút |

Form tại chỗ gồm OpenAI ID/enabled, Local MCP, browser, provider sign-in check, cấu hình managed agents và mọi `codemcp.*` setting trong Settings page. Đối tượng sửa trọn vẹn (kể cả Named Tunnel) mở [tab trình sửa biểu mẫu](../guides/editor-ui.md#tab-trình-sửa-biểu-mẫu), xác nhận và hỏi secret bằng hộp thoại trên tab đó.

## `src/ui/change-diff.ts`

**Compare a recorded change with HEAD** (`codemcp.changes.openDiff` từ Changes page) mở VS Code diff editor, **không stage, commit hoặc edit**. Hai phía diff và tên file được ghi rõ. Nếu thiếu built-in Git extension, Kept notification báo sẽ mở file thay vì diff.

> Danh sách lời gọi native còn được bảo vệ bằng bài test `test/native-ux.test.ts`; khi thêm UI flow mới cần cập nhật chính sách và test tương ứng.
