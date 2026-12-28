# Browser tools

**Ngôn ngữ:** [English](../../guides/browser.md) · **Tiếng Việt**.

CodeMCP cung cấp cho MCP client các tool `browser_*`: phiên và tab, điều hướng và lịch sử, chuột và bàn phím, tải file lên, đọc trang (snapshot, screenshot, link, ảnh, bảng, cây accessibility, console, network), script trong trang, chuyển cookie và storage qua thư mục trên host, giả lập và xuất HAR. [Tham chiếu tool](../reference/tools.md#công-cụ-trình-duyệt) liệt kê từng tool cùng category và việc nó có hỏi hay không. Engine duy nhất là **Camoufox**, Firefox tăng cường quyền riêng tư của CodeMCP, cài trong Runtimes & Assets và được điều khiển qua automation pipe của nó. Không còn Integrated Browser, Chrome/Edge/Chromium đã cài, driver CDP hay bất kỳ cài đặt, lệnh hoặc nút nào để chọn trình duyệt, thư mục hồ sơ Chrome hay mã ứng dụng của trình kết nối. Camoufox chưa cài hoặc không khởi động được → các tool trả `Unavailable` đúng thực tế, phần còn lại không bị ảnh hưởng. CodeMCP không đăng nhập trang web nào thay bạn hay thay client.

Cài đặt cũ có nhắc tới engine đã bị gỡ (`codemcp.browser.backend`, `codemcp.browser.external.*`, `codemcp.browser.headless`) vẫn nạp được; các giá trị đó bị bỏ qua. Không có gì được migrate, sao chép hoặc xóa, nhất là thư mục hồ sơ Chrome bạn có thể còn để trên đĩa.

## Trang Browser và chế độ xem trực tiếp

Trang **Browser** của Control Center (Integrations, Browser) là trung tâm điều khiển của trình duyệt Camoufox, gồm bốn tab:

- **Overview**: Camoufox có chạy được ngay không (đã cài kèm phiên bản, đang cài, lỗi, offline hoặc không có cho nền tảng này; không bao giờ báo sẵn sàng nếu Asset Manager chưa báo), liên kết tới **Runtimes & Assets** để cài, cài lại hoặc dọn phiên bản cũ, cùng số hồ sơ, phiên, thẻ và chế độ xem trực tiếp.
- **Profiles**: tạo, xóa, đổi chế độ và chia sẻ hồ sơ *của công cụ*. Công cụ trình duyệt chỉ mở được hồ sơ sau khi bạn cấp quyền cho bên gọi của nó. Thu hồi quyền sẽ đóng các phiên của bên gọi đó trên hồ sơ, xóa hồ sơ sẽ xóa cookie và phiên đăng nhập trong đó; mỗi thao tác đều hỏi trước. **Profile đăng nhập của phiên bản trước** được liệt kê riêng khi còn trên máy này: chỉ có thể xóa nó, và việc xóa gỡ khỏi đĩa các phiên đăng nhập ChatGPT và Gemini đã lưu trong đó. Công cụ không bao giờ mở được nó.
- **Sessions**: mọi phiên đang mở với chủ sở hữu, loại hồ sơ (riêng tư hoặc đã lưu), chế độ, thẻ, chế độ xem trực tiếp và việc bạn có đang điều khiển hay không. Bạn có thể **mở chế độ xem**, đóng một phiên hoặc một thẻ, hoặc khởi động lại phiên ở chế độ còn lại. Trình duyệt đang chạy không đổi được chế độ, nên khởi động lại sẽ đóng các phiên của hồ sơ: các trang, biểu mẫu và trạng thái chưa lưu trong đó sẽ mất và tác nhân phải mở lại trình duyệt. Phiên riêng tư không có hồ sơ để khởi động lại; hãy đóng nó.
- **Settings**: chế độ mà phiên riêng tư bắt đầu (`codemcp.browser.privateMode`, mặc định không cửa sổ) và các giới hạn cố định của gateway.

**Mở chế độ xem** mở một thẻ soạn thảo riêng cho phiên đó (không phải một trang của Control Center). Phiên có cửa sổ riêng hiển thị một thẻ thông tin với thao tác **Đưa cửa sổ lên trước**; không có hình ảnh nào được truyền. Phiên không cửa sổ được truyền dưới dạng ảnh của thẻ: mặc định 8 ảnh mỗi giây ở 960 x 600, không bao giờ quá 15 ảnh mỗi giây hay 1280 x 800, mỗi ảnh phải được xác nhận mới gửi ảnh tiếp và có giới hạn băng thông. Chỉ thẻ đã mở luồng mới nhận ảnh, mỗi cửa sổ có tối đa 2 chế độ xem và gateway tối đa 4, các chế độ xem của cùng một thẻ trình duyệt dùng chung một lần ghi hình, và không ảnh nào bị ghi log, trace, audit hay ghi ra đĩa (nhật ký audit chỉ ghi việc một chế độ xem được mở, điều khiển hoặc đóng). Luồng kết thúc khi bạn đóng hoặc ẩn thẻ, khi thẻ trình duyệt đang hiển thị bị đóng hoặc sập, khi phiên kết thúc, khi cửa sổ mất kết nối gateway và khi không gian làm việc của cửa sổ thay đổi; thẻ sẽ nói rõ lý do.

**Giành quyền điều khiển** cho phép bạn nhấp và gõ trong ảnh. Khi bạn giữ quyền, các lệnh trình duyệt của tác nhân bị từ chối (một người đang điều khiển trình duyệt này), và bạn không giành được quyền khi tác nhân đang giữa một thao tác. Con trỏ và bàn phím được ánh xạ từ ảnh sang trang theo kích thước thấy lần cuối; đây không phải phát lại chính xác từng điểm ảnh. Khi bạn thôi giữ quyền, các phím và nút chuột bạn còn giữ được nhả trong trang, và các tham chiếu phần tử mà tác nhân đang giữ bị thu hồi, nên nó phải xem lại trang trước thao tác tiếp theo. **Shift+Escape** trả quyền điều khiển bằng bàn phím.

Gateway và trình duyệt của nó chạy trên máy lưu trữ extension. Ở cửa sổ remote đó là máy remote: chế độ xem hiển thị ảnh từ máy đó, và cửa sổ trình duyệt có giao diện sẽ mở trên màn hình của máy đó, có thể không phải màn hình bạn đang nhìn.

## Settings

`codemcp.browser.privateMode` (`headless` mặc định | `headed`) và `codemcp.browser.allowPrivateNetwork` (mặc định tắt: đích private và loopback bị từ chối, thực thi bằng proxy lọc). Command Palette: **CodeMCP: Test Browser**, **Close All Browser Sessions** và các lệnh của Browser hub (hồ sơ, phiên, viewer). Không có gì tự khởi động trình duyệt.

## Những tính năng đã triển khai

- **Session:** tối đa 8 đồng thời, 2 mỗi caller. Session thuộc principal mở nó, caller khác nhận `no such browser session`. Gắn workspace activation và đóng khi lease đổi/kết thúc (kiểm tra mỗi 0,5 giây và mỗi call). Session là trình duyệt do CodeMCP khởi động; trình duyệt và tab của người dùng không bao giờ được attach/adopt.
- **Profile:** phiên riêng tư dùng profile **tạm** được xóa khi đóng.
- **Vị trí hoạt động:** gateway tự điều khiển Camoufox qua automation pipe (journal, fencing, approval); không có cổng debug mạng. Đích private và loopback bị từ chối trừ khi owner cho phép.
- **Approval:** `browser_open`/`browser_navigate` thuộc `network`, `browser_click`/`browser_type` thuộc `control`, tuân theo [permission mode](permissions-and-operations.md#các-permission-mode): mode mặc định sẽ hỏi và hiển thị URL hoặc mục tiêu: ref của element, toàn bộ selector hoặc tọa độ, tab, cùng role và tên mà lần click yêu cầu. Script trong trang (`browser_evaluate`, `browser_init_script`), nạp cookie hoặc localStorage vào phiên và xuất storage state thuộc `execute`, nên Auto Execute và Trusted Workspace chạy không hỏi; ở mode có hỏi thì mỗi call đều hỏi, không có grant cho cả phiên. Snapshot/screenshot/close không bao giờ hỏi.
- **URL policy:** chỉ `http`/`https` không chứa username/password. Từ chối `file:`, `chrome:`, `devtools:`, `javascript:`, `data:`, `view-source:` trước khi mở.
- **Đăng nhập:** người dùng thao tác thủ công. Không cho type vào password field, kể cả field nằm trong frame hoặc shadow root, và không gõ ký tự nào khi focus đang ở frame của site khác; không đọc password; không tự giải CAPTCHA/MFA/passkey/bot-check.
- **Cookie và storage:** `browser_export_storage_state` lưu chúng vào một file trong thư mục browser exports trên host; `browser_import_cookies` nạp một file từ thư mục cookies trên host và `browser_import_local_storage` ghi các giá trị nêu trong call. Giá trị cookie và storage của trình duyệt không bao giờ được trả về cho client.
- **Nội dung không tin cậy:** snapshot/screenshot đánh dấu `[UNTRUSTED WEB CONTENT ...]` và `untrusted:true`. Prompt injection từ web chỉ được giảm nguy cơ bằng nhãn và approval, không thể ngăn hoàn toàn.
- **Telemetry:** URL trong tool result bỏ query/fragment; audit chỉ lưu fingerprint argument; error không chứa nội dung trang, URL hoặc local path.

## Giới hạn gateway duy nhất

Gateway, các browser session của nó và active workspace có phạm vi **mỗi host máy**. Local window và Remote-WSL window có gateway/session riêng.

## Phạm vi kiểm thử

Camoufox thật với site local qua Manager và gateway thật (navigate/read/click/type/screenshot, cleanup, hai principal cách ly, password refusal, URL policy, proxy private-network, limits, generation fencing, crash, profile và viewer); gateway thật test approvals/NotActive/handoff/`Unavailable` khi thiếu Camoufox. **Chưa kiểm thử** remote browser session, SSH/Dev Containers.

Các harness kiểm thử cần Camoufox giữ archive đã xác minh tại `<repo>/.local/camoufox-cache` (`CODEMCP_ASSET_CACHE`), nên lần chạy sau không tải lại; Asset Manager vẫn băm archive trong cache và so với digest GitHub công bố.
