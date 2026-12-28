# Native prompts và xác nhận trong VS Code

**Ngôn ngữ:** [English](../../development/native-ux.md) · **Tiếng Việt**.

Tài liệu này kiểm kê các lời gọi `showWarningMessage`, `showInformationMessage`, `showErrorMessage`, `showQuickPick` và `showInputBox` trong `extensions/codemcp/src`, cùng lý do chọn giao diện.

**Quy tắc:** quyết định làm thay đổi hoặc công khai dữ liệu phải là **hộp thoại xác nhận** (`confirmPick` tại `src/ui/flow-vscode.ts`). Tiêu đề là câu hỏi; phần detail nêu rõ điều sẽ/không xảy ra; hai nút là Cancel và nút xác nhận duy nhất; Escape/đóng bỏ qua không thực hiện. Câu hỏi nhiều đáp án là lựa chọn (`choosePick`, văn bản trong `src/ui/confirm-pick.ts`, không có dòng Cancel, `ignoreFocusOut` bật). Trên trang, lựa chọn là danh sách radio kèm Apply và Cancel: chọn một dòng chưa áp dụng gì. Thông báo chỉ đưa ra kết quả vẫn là notification không modal. `{modal:true}` chỉ xuất hiện trong `src/ui/flow-vscode.ts` (`nativeDialogs`), và `test/native-ux.test.ts` bảo vệ điều này.

**Nơi hiển thị hộp thoại:** lệnh hoặc lần lưu form do trang Control Center khởi động (`ControlCenter.act`/`submit`) chạy trong `runWithSurface` (`src/ui/page-dialogs.ts`), nên `confirmPick` và `askInput` của nó được hỏi ngay trên trang bằng Radix `AlertDialog` (xác nhận) hoặc `Dialog` (nhập giá trị) phủ lên trang (`src/webview/control-center/page-dialog.tsx`). Host dựng và quyết định câu hỏi; trang chỉ trả lời một lần kèm id (`dialog.confirm`/`dialog.input`, giải mã ở `src/ui/dialog-types.ts`). Trang bị ẩn, tải lại hoặc đóng sẽ từ chối mọi hộp thoại đang mở. Cùng lệnh đó chạy từ Command Palette, status bar hoặc khi trang bị ẩn thì dùng modal và Input Box của editor.

Danh sách ngắn chọn một trong nhiều mục (workspace, backend trình duyệt, chế độ ghi, thời gian giữ, export, phạm vi xóa) đi qua `pickItem` trong `src/ui/flow-vscode.ts`: Quick Pick, hoặc hộp thoại danh sách của trang khi trang khởi động lệnh. Danh sách dài, cần tìm kiếm hoặc chỉ để xem vẫn là Quick Pick: trình quản lý memory và kỹ năng (`manage.ts`) và các help guide. Input Box của tunnel Cloudflare và OpenAI cùng "start again" dùng `askInput` như các chỗ khác.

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
| Restart gateway | QP | Có thể gián đoạn request, token đổi, workspace không đổi; dùng được từ mọi cửa sổ, thất bại thì báo lỗi; **Cancel** mặc định |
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
| Diagnostics copied, không có operation dừng được | Kept | Thông báo ngữ cảnh |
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
| Reinstall, Clean up | QP | Nêu version được tải/kiểm tra, version được giữ, version xóa; Cancel mặc định |
| Stop hoặc Reset eval kernel | QP | Cảnh báo cell bị gián đoạn, biến mất, process kết thúc; **không undo file** |
| Retry, Cancel download | Kept | Chỉ ảnh hưởng download, không làm thay đổi bản đã cài |
| Thành công/từ chối | Kept | Chỉ báo `stopped` khi host xác nhận thật |

## `src/ui/help-guides.ts`

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Mở help guide (`codemcp.help.openGuide`, `showQuickPick`) | Native | Hiển thị title, id và summary của từng guide; mở tài liệu `codemcp-help:` chỉ đọc, không cấp quyền và không ghi gì |
| Lệnh nhận id guide không tồn tại | Kept | Nêu rõ không có guide nào mang id đó |

## `src/ui/manage.ts`

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Lỗi lệnh | Kept | Nêu lý do |
| Memory list/actions, skills | Native | Chọn action cụ thể; Delete là hành động riêng |
| Thêm/sửa memory | Input | Từ chối credentials, kiểm tra dữ liệu |
| Import memory | QP | Re-check và đánh dấu unverified, không sửa entry hiện có |
| Adopt memory | QP | Chỉ đọc database khác, thêm entry được chọn |
| Kết quả import/adopt | Kept | Báo số lượng |

## `src/ui/local-data-vscode.ts`

`CodeMCP: Delete Local Data`, chỉ chạy từ Command Palette.

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Xác nhận xóa (`confirmPick`) | QP | Nêu dữ liệu cục bộ và khóa đã lưu nào bị xóa, phần nào giữ lại; Cancel là mặc định |
| Đã xong (`showInformationMessage`, nút **Uninstall** và **Reload Window**) | Kept | Chỉ nút được bấm mới gỡ extension; nêu phần đã xóa và phần không xóa được |
| Từ chối và lỗi | Kept | Nêu vì sao không xóa, hoặc không xóa hết |

## `src/ui/capability-vscode.ts`

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Xem lại toàn bộ một định nghĩa hoặc bundle (`TextDocumentContentProvider` `codemcp-review:` + `showInformationMessage`) | Notification | Mở tài liệu chỉ đọc ghi đủ mọi file, server và giá trị, không rút gọn, nên vẫn đọc được trong lúc được hỏi. Chỉ ghi hoặc tin cậy khi bấm đúng nút được nêu tên; bỏ qua thì không làm gì |
| Loại `.cm` khỏi Git (`showWarningMessage` / `showInformationMessage`) | Kept | Nêu lý do không làm được, đã loại từ trước, hoặc đã làm xong |

## `src/ui/flow-vscode.ts` và `src/ui/approval-vscode.ts`

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Các flow của Operations (dừng, dừng những gì có thể rồi deactivate, reconcile, Full Control: `confirm`) | QP | Nêu những gì bị dừng hoặc thay đổi; Cancel và một nút xác nhận |
| Các flow của Operations (thứ đang chặn deactivate, permission mode: `choose`) | Native | Chỉ là lựa chọn; Escape không làm gì |
| Flow `info` / `warn` | Kept | Chỉ báo kết quả |
| Câu hỏi phê duyệt (`createWebviewPanel`, chỉ cho `ui.approve`, tức khi policy là `ask`) | Page | Mở ngay một trang có theme, hiển thị chính xác lệnh, nội dung hoặc code, ai gọi, chạy ở đâu và đồng hồ đếm ngược; **không** có notification hay Quick Pick đứng trước. Escape hoặc đóng trang = **Deny**. Quyết định tự động không mở trang |
| Preview chỉ đọc (`TextDocumentContentProvider` `codemcp-approval:`, `showTextDocument` / `vscode.diff` bên cạnh trang) | Editor | Cùng nội dung, chỉ đọc, chỉ mở bằng nút **Open in Editor / Open Diff** của trang. Đóng preview không quyết định gì |
| Thông báo từ chối (`showWarningMessage`) | Kept | Vì sao yêu cầu bị từ chối: không hiển thị được đầy đủ, hoặc không mở được trang |

## `src/ui/oauth-vscode.ts`

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Client yêu cầu kết nối OAuth | Page | Mở ngay, các request sau xếp hàng. Hiển thị identity, redirect, scopes, workspace, countdown. Deny được focus; Escape/đóng = Deny, không toast/Quick Pick trung gian |
| Không thể duyệt (workspace đổi, timeout, page lỗi) | Kept | Giải thích lý do và yêu cầu client thử lại |
| Nhập HTTPS public URL | Input | Chỉ nhận HTTPS origin, không tự publish |
| Tắt OAuth, đổi URL, No authentication, Revoke và Revoke all | QP | Cảnh báo client nào mất truy cập, Cancel mặc định |
| Danh sách client, pending consent, authentication mode | Native | Mỗi client có identity, scopes, thời gian |
| Kết quả và lỗi OAuth | Kept | Báo trạng thái |
| Tạo client cho connector (tab trình sửa biểu mẫu; client ID và secret hiện một lần trong hộp thoại), xóa client đó (`confirmPick`) | Tab / QP | Xóa thì các kết nối của client ngừng hoạt động; câu hỏi nêu tên client và những gì dừng lại |

## `src/ui/telegram-vscode.ts`

Dùng lại flow, hộp thoại xác nhận và helper trang có theme của trang OAuth và trang phê duyệt.

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Xem lại yêu cầu ghép đôi Telegram (`createWebviewPanel`, mở ngay; yêu cầu sau xếp hàng) | Page | Hiển thị tên Telegram, username, user id dạng số, chat id riêng, ngôn ngữ, giờ yêu cầu, hạn, và "Not available from Telegram" cho thiết bị. Deny được focus, Escape không làm gì; đóng trang, hết hạn hoặc mất gateway thì yêu cầu vẫn chờ (không bao giờ tự duyệt hay tự từ chối) |
| Bot token, giờ yên lặng (`showInputBox`) | Input | Nêu giá trị dùng để làm gì; token nhập trong ô che nội dung và không bao giờ hiện lại |
| Gỡ token, thu hồi tài khoản, tạo lại mã khi còn yêu cầu chờ, bật tính năng nhạy cảm hoặc có tác động (`confirmPick`) | QP | Nêu những gì thay đổi; Cancel mặc định |
| Chọn vai trò và chế độ (`flow.choose`) | Native | Mỗi lựa chọn một dòng |
| Kết quả và từ chối (`flow.info` / `flow.warn`, `showErrorMessage` khi lệnh lỗi) | Kept | Chỉ báo kết quả, không bao giờ có token hay mã ghép đôi |

## `src/ui/telemetry-vscode.ts`

Dùng lại hộp thoại xác nhận, Input Box và Quick Pick của trang phê duyệt; không có webview riêng. Quy tắc: `src/ui/telemetry.ts`.

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Đề nghị gửi số liệu sử dụng ẩn danh, một lần trong bản release có địa chỉ dịch vụ (`confirmPick`; từ chối hoặc đóng thì không đổi gì và không hỏi lại) | QP | Nêu những gì được gửi (chỉ mã; không bao giờ có nội dung, đường dẫn, tham số, URL hay tên), rằng không gửi gì khi chưa đồng ý và đổi ở đâu; Cancel mặc định |
| Mô tả sự cố cho báo cáo hỗ trợ (`askInput`) | Input | Nội dung được hiển thị trong báo cáo trước khi gửi |
| Gửi hoặc lưu báo cáo hỗ trợ đang mở đầy đủ trong editor (`choosePick`) | Native | Nêu kích thước và rằng báo cáo chỉ có số đếm, tên công cụ, nhóm, kết quả và thời gian; Cancel thì không gửi cũng không lưu |
| Báo cáo đã gửi, đã lưu hoặc lỗi (`showInformationMessage`, `showErrorMessage`) | Kept | Kết quả và id ngắn của báo cáo, không bao giờ có nội dung báo cáo |

## `src/ui/plans-vscode.ts`

Dùng lại hộp thoại xác nhận, Input Box, Quick Pick và helper trang có theme của trang phê duyệt. Quy tắc: `src/ui/plans-flow.ts`, `src/ui/plans-review.ts`, `src/ui/plan-documents.ts`.

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Xem lại work plan (`createWebviewPanel`, chỉ mở bằng nút Review hoặc `codemcp.plans.review`; nơi duy nhất duyệt được plan) | Page | Hiển thị toàn bộ Markdown (bản xem trước và nguồn chính xác), toàn bộ ledger, lint, thay đổi so với revision đã duyệt, hai hash và workspace. Close được focus, Escape và đóng trang không quyết định gì; không approval nào của gateway, nút Telegram hay session grant nào tới được đây |
| Khóa một quyết định, xóa plan, kết thúc Plan Mode (`confirmPick`) | QP | Khóa đánh dấu quyết định là của bạn; xóa là vĩnh viễn; kết thúc thay đổi những gì session được làm. Nêu rõ điều thay đổi và không thay đổi; Cancel mặc định |
| Nhận xét, trả về bản nháp (`showInputBox`) | Input | Nội dung được gửi tới agent cùng plan |
| Chọn plan khi chạy từ Command Palette, Compare / Reload sau khi lưu bị từ chối (`showQuickPick`) | Native | Reload bỏ phần đã sửa (sau một `confirmPick`); mỗi plan hoặc lựa chọn một dòng |
| Kết quả, từ chối và lỗi (`showInformationMessage`, `showWarningMessage`, `showErrorMessage`) | Kept | Khi lưu bị từ chối, thông báo nói phần đã sửa vẫn được giữ và đưa ra Compare hoặc Reload |

## `src/workspace/editor.ts`

Một cảnh báo khi cài đặt `codemcp.terminal.*` có giá trị mà CodeMCP không dùng được: nêu tên cài đặt và giá trị được dùng thay thế. Cảnh báo không hỏi gì và chỉ hiện lại khi điều sai thay đổi.

## `src/ui/problems-vscode.ts`

Sao chép prompt giao một diagnostic hoặc stack trace cho agent. Không mở danh sách chọn hay modal: thông báo trên status bar xác nhận đã sao chép; cảnh báo cho biết không có gì để sao chép, hoặc cửa sổ chưa được kích hoạt (kèm nút **Activate**); thất bại là thông báo lỗi.

## `src/ui/whats-new-vscode.ts`

Một notification sau khi cập nhật, hiện một lần cho mỗi phiên bản với nút **See what is new** mở trang Control Center; bỏ qua hoặc đóng thì không đổi gì. Cài mới hoặc hạ phiên bản thì không hiện gì. Quy tắc: `src/ui/whats-new.ts`.

## Subagent (`src/ui/subagent-flow.ts`, lệnh trong `src/ui/subagent-vscode.ts`)

Mở từ trang Subagent và Command Palette, dùng chung helper với các flow khác. Không lệnh nào khởi động một lượt chạy.

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Hủy một lượt chạy | QP | Nêu rõ những gì đã thay đổi vẫn giữ nguyên; sau đó chỉ báo trạng thái mà gateway trả về |
| Tắt subagent | QP | Không lượt chạy mới nào bắt đầu; nêu số lượt chạy chưa kết thúc sẽ bị hủy |
| Đặt trần scope | QP | Hỏi xác nhận khi thêm scope hoặc khi có lượt chạy bị hủy, và luôn hỏi lại nếu cài đặt đã đổi trong lúc chọn: nêu quyền hiện tại, phần thêm, phần thu hồi và các lượt bị hủy |
| Đặt budget, số lượt chạy cùng lúc | Native | Nêu khoảng giá trị cho phép |
| Cấm một đường dẫn | Native, QP | Khi còn lượt chạy thì hỏi xác nhận và nêu số lượt sẽ bị hủy |
| Ngừng cấm một đường dẫn | QP | Nêu rõ lượt chạy có thể truy cập lại trong phạm vi các giới hạn khác |
| Kết quả và từ chối | Kept | Cài đặt không đọc được thì không bao giờ bị ghi đè |

## Forms trong Control Center và native UI

Hầu hết cấu hình thông thường đã chuyển sang **Control Center forms** ([Editor UI](../guides/editor-ui.md)). Native prompt còn lại vì các lý do:

| Native prompt | Vì sao giữ |
| --- | --- |
| Confirm Quick Pick: bật Named Tunnel, cho phép duyệt mạng riêng, xóa secret, Full Control, Quick Tunnel, copy connection, revoke, restart | Hành động công khai/xóa/thay đổi bảo mật cần xác nhận trong UI editor; Cancel mặc định thay vì để webview tự script |
| Permission mode | Chọn mode mới phải chủ động, tăng quyền có confirmation |
| OAuth Set HTTPS URL | Giữ Input Box hiện có với validation |
| Named token / OpenAI key / Telegram bot token | Secret được hỏi bằng hộp thoại che nội dung (trên trang hoặc Input Box), không phải field của form |

Form tại chỗ gồm OpenAI ID/enabled, Local MCP, browser và mọi `codemcp.*` setting trong Settings page. Đối tượng sửa trọn vẹn (kể cả Named Tunnel) mở [tab trình sửa biểu mẫu](../guides/editor-ui.md#tab-trình-sửa-biểu-mẫu), xác nhận và hỏi secret bằng hộp thoại trên tab đó.

## `src/ui/change-diff.ts`

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| So sánh một thay đổi đã ghi với HEAD (`codemcp.changes.openDiff`, chỉ từ trang Changes) | Tab editor | Mở diff editor có sẵn, ghi rõ tên file và hai phía; **không stage, commit hay sửa** |
| Thiếu Git extension có sẵn (`showInformationMessage`) | Kept | File được mở thay cho bản so sánh |

## Browser hub (`src/ui/browser-hub-flow.ts`, lệnh trong `src/ui/browser-hub-vscode.ts`)

Mỗi nút của trang Browser (Profiles, Sessions, Settings) là một lệnh, và lệnh hỏi trước khi kết thúc hoặc xóa thứ gì: hỏi ngay trên trang khi trang khởi động nó (`runWithSurface`), nếu không thì bằng hộp thoại của editor. Không gửi gì tới gateway trước khi có câu trả lời.

| Tác vụ | Cách hiển thị | Hành vi |
| --- | --- | --- |
| Tạo profile (`input` cho tên, `choose` cho chế độ) | Input, Native | Chưa tạo gì cho đến khi trả lời cả hai |
| Xóa profile (`confirm`) | QP | Xóa cookie và thông tin đăng nhập, đóng các phiên đang mở; nêu rõ không hoàn tác được và bao nhiêu phiên bị đóng |
| Đổi chế độ của profile (`choose`, rồi `confirm` khi có phiên đang mở) | Native, QP | Khi phiên khởi động lại, trang và trạng thái chưa lưu trong đó bị mất |
| Cho một bên gọi dùng profile (`choose` bên gọi đã biết hoặc nhập id) | Native, Input | Nêu ai được mở profile bằng công cụ trình duyệt |
| Thu hồi quyền dùng của một bên gọi (`confirm`) | QP | Đóng các phiên bên gọi đó đang mở trên profile; nêu số phiên bị đóng |
| Đóng phiên, đóng tab, khởi động lại phiên ở chế độ còn lại (`confirm`) | QP | Nêu những gì bị mất; khi khởi động lại còn nói agent phải mở lại trình duyệt |
| Dùng Camoufox cho công cụ trình duyệt, đặt chế độ của phiên riêng tư | Native | Nêu điều thay đổi và rằng phiên đang mở giữ nguyên chế độ |
| Kết quả và từ chối (`ui.info` / `ui.warn`) | Kept | Chỉ báo kết quả |

## `src/ui/browser-viewer-vscode.ts`

Trình xem là một tab editor riêng (`codemcp.browserViewer`), chỉ được tạo cho phiên mà trang Browser đã liệt kê. Nó không có câu hỏi hay notification riêng.

> Danh sách lời gọi native còn được bảo vệ bằng bài test `test/native-ux.test.ts`; khi thêm UI flow mới cần cập nhật chính sách và test tương ứng.
