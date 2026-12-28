# Activity và lịch sử cuộc gọi

**Ngôn ngữ:** [English](../../guides/activity-and-call-history.md) · **Tiếng Việt**.

![Activity trong Control Center: cài đặt capture, bộ lọc và danh sách cuộc gọi trực tiếp](../../images/activity-call-history-dark.png)

**Control Center → Work → Tools & data → Activity & Approvals** ghi lại hoạt động của AI client qua CodeMCP: ai gọi tool nào, input, kết quả CodeMCP trả về, approval và thời điểm. Đây là dữ liệu **riêng tư, lưu cục bộ** do bạn kiểm soát. Không MCP client, remote caller, subagent hay cell `execute` nào có thể đọc, thay đổi, export hoặc xóa lịch sử này — kể cả ở permission mode Full Control. `trace.*` chỉ có trên kết nối của VS Code window đã xác thực, **không phải** MCP tool/resource/prompt.

## Những gì được ghi

Gateway ghi mọi tool call từ Local HTTP, OpenAI Tunnel, Cloudflare Tunnel, nested `execute` và subagent.

| Mục | Dữ liệu hiển thị |
| --- | --- |
| Request | Tool/category/caller/ingress/thời gian, tóm tắt an toàn và **input gốc** đã che credential, được chụp **trước** permission check nên cả lời gọi bị từ chối vẫn có trace; `search` không chạy gì và không để lại bản ghi |
| Policy | Permission mode và bước approval: đang đợi, cho phép một lần, cho phép phiên, cho phép theo mode, deny |
| Result | Result chính xác gateway trả về lớp MCP (content/structured content) hoặc error, chụp khi trả về; **không đọc lại file** để tái tạo. Với call nhắc đến file credential, và ở chế độ *chỉ metadata*, chỉ mã lỗi được giữ |
| Outcome | `completed`, `failed`, `refused`, `cancelled`, `unknown`; duration |
| Liên kết | Nested `execute` calls gắn call cha; thay đổi do editor và execution log liên kết operation ID; start process/test/debug/browser không có nghĩa resource đó đã kết thúc (xem Operations) |
| Timeline | Nhận request, bind workspace, xin approval, dispatch, hoàn tất; trạng thái phục hồi sau restart là unknown |

Input/output có **capture state** riêng: *Captured*, *Captured, secrets masked*, *Cut at the size limit*, *Withheld: credential content*, *Not captured: capture is metadata only*, *Not available*, *Lost: recorder busy / storage failed*. UI không tự biến **không có dữ liệu** thành **chưa capture**, vì đó là hai tình huống khác nhau.

## Những gì không ghi / không thể biết

- **Credentials:** các key `password`, `token`, `secret`, `authorization`, `cookie`, `api_key`; bearer/JWT/private key/URL password/`name=value` và toàn bộ header `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie` (mọi scheme, tham số và cookie, đến hết header) được che **trước** khi ghi, kể cả trong văn bản vốn là JSON. Input/output khi request chỉ tới credential file (`.env*`, `.npmrc`, SSH key, `*.pem`, `.git/config`…) bị giữ lại toàn bộ. Không lưu image/binary. Quy tắc cũng áp dụng với debug capture. **Pattern masking không đảm bảo phát hiện mọi secret trong free text**: luôn đọc export trước khi chia sẻ.
- **Delivery:** gateway chỉ biết đã trả response, **không thể biết client có nhận không**; hiển thị `not observable`.
- **Output liên tục của process:** stdout/stderr masked ở execution log trong Operations, trace chỉ liên kết log, không copy output đó.
- **Side effects ngoài editor:** chương trình có thể sửa file bên ngoài VS Code; CodeMCP chỉ liệt kê thay đổi đã quan sát được qua editor và nêu rõ trường hợp không quan sát hết.
- **Lịch sử trước tính năng**, hoặc khi capture tắt, không được tái tạo. `audit.list` cũ trong RAM còn phục vụ tương thích nhưng không migration.
- **Giới hạn bảo mật hệ điều hành:** process chạy dưới tài khoản của bạn có thể đọc file state. Unix dùng quyền 0700/0600; Windows kế thừa quyền thư mục per-user mà CodeMCP không tự kiểm chứng. Store **không tamper-proof**.

## Cài đặt capture

**Capture settings…** / **CodeMCP: Call History Settings**:

| Mode | Lưu gì |
| --- | --- |
| **Safe full trace** (mặc định) | Input/result đã che hoặc giữ lại credential, tối đa **256 KiB** mỗi payload |
| **Metadata only** | Caller, tool, outcome, thời gian; không lưu input/output |
| **Debug capture (30 minutes)** | Payload tới **4 MiB**, tự quay lại safe trace sau 30 phút ngay cả khi không có cửa sổ; vẫn không lưu credential |

Retention: call đã hoàn tất mặc định **30 ngày** (chọn 7/30/90/365), tối đa **50.000 call** và **256 MiB** (có thể chỉnh 64 MiB–4 GiB). Xóa call hoàn tất cũ nhất trước, không xóa call đang chạy. Quét khi startup, mỗi giờ và khi store tăng. Khi payload đến nhanh hơn tốc độ ghi, các payload mới nhất được đánh dấu mất vì bộ ghi bận, còn bản ghi call vẫn giữ. Setting mới chỉ áp dụng cuộc gọi **mới**.

## Cập nhật trực tiếp

Danh sách hiển thị ngay khi có call, **không cần Refresh hoặc polling**. **Pause display** chỉ đóng băng phần nhìn; recording/stream vẫn hoạt động và UI đếm số call mới. **Resume** bắt kịp. Ẩn tab sẽ unsubscribe; mở lại resume từ cursor cũ hoặc hiện banner **History gap** nếu không replay được, rồi reload store.

**Open live log** mở output channel có một dòng mỗi event khi nó đang mở, **không chứa payload input/output**. 100 call mới nhất được đọc trước; **Load older calls** đọc tiếp 100 call theo cursor, đến tận call cũ nhất trong store. Trang giữ tối đa 5.000 call: quá mức đó, các call mới nhất rời danh sách khi call cũ hơn được tải, và **Show the newest calls** đưa bạn trở lại. Chip trạng thái, phạm vi và ô tìm kiếm lọc ngay ở gateway nên áp dụng cho mọi trang, không chỉ phần đã tải. Mỗi call mở chi tiết (input, output, thay đổi, timeline, artifact) trong một tab riêng. Cột Caller hiện tên ứng dụng khách OAuth nếu gateway biết, nếu không thì hiện transport tương ứng. Bộ đếm dùng toàn store, không chỉ page đang hiển thị.

## Chi tiết, export và xóa

Chọn call để xem **Overview, Input, Output, Changes, Timeline, Artifacts**. Text dài hiển thị excerpt; **Open full text** mở tài liệu editor chỉ đọc, paging, tối đa **4 MiB**. Captured text hiển thị dạng plain text, không render HTML/markup.

Một lần chạy `execute` của Code Mode mở ở phần **Source**: code đã được đưa vào (JavaScript, TypeScript hoặc Python) kèm runtime và session, sau đó là kết quả; input, output và lỗi vẫn xem được dạng JSON. Trong bản xem trước, phần giữa của chuỗi literal dài hơn 100 ký tự được gập lại (**Show strings** / **Fold strings**), giữ cả hai đầu và toàn bộ code xung quanh; output dài được thu gọn cho đến khi bạn chọn **Show all**. **Open code**, **Open input JSON**, **Open output JSON** mở tài liệu editor chỉ đọc, đúng kiểu, và Copy lấy toàn bộ text đã lưu chứ không lấy bản đã gập. Đây là bản đã lưu: secret vẫn bị che, và khi input đã lưu không đầy đủ hoặc không được ghi thì không hiện source chứ không dựng lại. Lời gọi `execute` với `action: "call"` hiện như tool được gọi. Trang approval luôn hiện code nguyên văn, không gập.

- **Export…:** ghi JSON vào file do bạn chọn qua Save Dialog; chọn chỉ metadata hoặc kèm payload đã lưu (che secret lần nữa lúc xuất). File chứa mọi call khớp phạm vi, trạng thái và tìm kiếm đang hiển thị. Manifest ở cuối file gồm số call và các thao tác xử lý; file chỉ được ghi khi toàn bộ quá trình export thành công. **Không upload**.
- **Clear history…:** xóa các call hoàn tất của workspace này hoặc tất cả workspace sau confirmation. Giữ call đang chạy, **không stop work**. Xóa mọi workspace cũng xóa các database đã bị cách ly vì hỏng. Xóa hết tạo store `epoch` mới; cursor cũ nhận gap, không thấy dữ liệu của epoch khác. Kết quả trả về muộn của call đã xóa bị bỏ, không khôi phục. Dòng đã xóa được overwrite tại chỗ; file JSON export và backup ngoài store **không bị xóa**.

## Lưu trữ, restart, lỗi

Hai file SQLite tại `<state-dir>/trace/`: `trace.db` (call/event/policy) và `trace-payload.db` (payload đã che). Sequence number bền vững, không dùng lại. Call còn mở khi gateway dừng sẽ hiện **Outcome unknown** sau restart, không tự coi thành công. Database lỗi được cách ly thành `*.corrupt-<time>` và tạo mới. Bản cách ly không sống lâu hơn lịch sử: nó bị xóa khi quá thời hạn lưu, hoặc khi bạn xóa mọi workspace. Bước kiểm tra toàn vẹn đầy đủ chạy sau khi khởi động, nên hỏng hóc nó tìm thấy được báo là ghi suy giảm và database bị cách ly ở lần khởi động sau. Database không mở được vì lý do khác (bị khóa, đầy đĩa, lỗi I/O) được để nguyên.

Nếu queue đầy hoặc ghi thất bại, **không làm chậm hoặc fail tool call**; Activity hiện **Recording is degraded** và số event mất. Khi lưu trữ hồi phục, ghi gap event. Nếu không mở store được, UI báo không ghi history.

Gateway chạy trên host chạy workspace, và lịch sử nằm trong state dir của nó tại đó. Trong cửa sổ remote (WSL/SSH/container), đó là **máy remote**, không phải máy bạn đang ngồi: input và kết quả đã ghi nằm trên máy remote, nơi có thể có người khác dùng chung. Các cửa sổ local và mỗi máy remote có lịch sử riêng.

## Dành cho developer

- Capture đặt tại **một chỗ**: `HubBackend::run_with` (`crates/gateway/src/backend.rs`), mọi ingress và eval bridge đều đi qua. `crates/gateway/src/trace.rs` có `COVERAGE` cho tất cả tool đã quảng bá (test fail nếu tool không được phân loại), và các method window-only `trace.list|get|payload|subscribe|unsubscribe|health|policy.get|policy.set|clear|export`.
- Store trong `crates/trace` gồm `TraceStore` và `redact`. Live batch `trace.events {after, upTo, epoch, events}` chỉ được nhận khi `after` bằng cursor hiện tại.
- UI: `extensions/codemcp/src/ui/trace-feed.ts` (state machine), `presentation/activity-page.ts` (blocks), `trace-vscode.ts` (command và read-only provider).