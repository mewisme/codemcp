# Browser tools

**Ngôn ngữ:** [English](../../guides/browser.md) · **Tiếng Việt**.

CodeMCP cung cấp `browser_open`, `browser_navigate`, `browser_snapshot`, `browser_screenshot`, `browser_click`, `browser_type`, `browser_list`, `browser_close` cho MCP client. Trình duyệt cũng được dùng cho đăng nhập provider và chat tab của người dùng. Engine duy nhất là **Camoufox**, Firefox tăng cường quyền riêng tư của CodeMCP, cài trong Runtimes & Assets và được điều khiển qua automation pipe của nó. Không còn Integrated Browser, Chrome/Edge/Chromium đã cài, driver CDP hay bất kỳ cài đặt, lệnh hoặc nút nào để chọn trình duyệt, thư mục hồ sơ Chrome hay mã ứng dụng của trình kết nối. Camoufox chưa cài hoặc không khởi động được → các tool trả `Unavailable` đúng thực tế, phần còn lại không bị ảnh hưởng. Mỗi tài khoản provider giữ hồ sơ đăng nhập riêng; việc đăng nhập do bạn thực hiện trong cửa sổ Camoufox có giao diện.

Cài đặt và tài khoản cũ có nhắc tới engine đã bị gỡ (`codemcp.browser.backend`, `codemcp.browser.external.*`, `codemcp.browser.headless`, `adapter` của tài khoản, thư mục hồ sơ Chrome hoặc mã ứng dụng của backend) vẫn nạp được; các giá trị đó bị bỏ qua. Không có gì được migrate, sao chép hoặc xóa, nhất là thư mục hồ sơ Chrome bạn có thể còn để trên đĩa.

## Trang Browser và chế độ xem trực tiếp

Trang **Browser** của Control Center (Integrations, Browser) là trung tâm điều khiển của trình duyệt Camoufox, gồm bốn tab:

- **Overview**: Camoufox có chạy được ngay không (đã cài kèm phiên bản, đang cài, lỗi, offline hoặc không có cho nền tảng này; không bao giờ báo sẵn sàng nếu Asset Manager chưa báo), liên kết tới **Runtimes & Assets** để cài, sửa và rollback, cùng số hồ sơ, phiên, thẻ và chế độ xem trực tiếp. Việc đăng nhập nhà cung cấp vẫn nằm ở **Agent backends**.
- **Profiles**: tạo, xóa, đổi chế độ và chia sẻ hồ sơ *của công cụ*. Công cụ trình duyệt chỉ mở được hồ sơ sau khi bạn cấp quyền cho bên gọi của nó. Thu hồi quyền sẽ đóng các phiên của bên gọi đó trên hồ sơ, xóa hồ sơ sẽ xóa cookie và phiên đăng nhập trong đó; mỗi thao tác đều hỏi trước. Hồ sơ của backend tác nhân chỉ hiển thị để xem: công cụ trình duyệt không dùng được và trang này không thay đổi chúng.
- **Sessions**: mọi phiên đang mở với chủ sở hữu, loại hồ sơ, chế độ, thẻ, chế độ xem trực tiếp và việc bạn có đang điều khiển hay không. Bạn có thể **mở chế độ xem**, đóng một phiên hoặc một thẻ, hoặc khởi động lại phiên ở chế độ còn lại. Trình duyệt đang chạy không đổi được chế độ, nên khởi động lại sẽ đóng các phiên của hồ sơ: các trang, biểu mẫu và trạng thái chưa lưu trong đó sẽ mất và tác nhân phải mở lại trình duyệt. Phiên riêng tư không có hồ sơ để khởi động lại; hãy đóng nó.
- **Settings**: chế độ mà phiên riêng tư bắt đầu (`codemcp.browser.privateMode`, mặc định không cửa sổ), chế độ mà profile của các backend agent làm việc (`codemcp.browser.agentMode`, mặc định không cửa sổ; cửa sổ hiển thị cho phép xem agent ChatGPT Web và Gemini Web) và các giới hạn cố định của gateway.

**Mở chế độ xem** mở một thẻ soạn thảo riêng cho phiên đó (không phải một trang của Control Center). Phiên có cửa sổ riêng hiển thị một thẻ thông tin với thao tác **Đưa cửa sổ lên trước**; không có hình ảnh nào được truyền. Phiên không cửa sổ được truyền dưới dạng ảnh của thẻ: mặc định 8 ảnh mỗi giây ở 960 x 600, không bao giờ quá 15 ảnh mỗi giây hay 1280 x 800, mỗi ảnh phải được xác nhận mới gửi ảnh tiếp và có giới hạn băng thông. Chỉ thẻ đã mở luồng mới nhận ảnh, mỗi cửa sổ có tối đa 2 chế độ xem và gateway tối đa 4, và không ảnh nào bị ghi log, trace, audit hay ghi ra đĩa (nhật ký audit chỉ ghi việc một chế độ xem được mở, điều khiển hoặc đóng). Luồng kết thúc khi bạn đóng hoặc ẩn thẻ, khi phiên kết thúc, khi cửa sổ mất kết nối gateway và khi không gian làm việc của cửa sổ thay đổi; thẻ sẽ nói rõ lý do.

**Giành quyền điều khiển** cho phép bạn nhấp và gõ trong ảnh. Khi bạn giữ quyền, các lệnh trình duyệt của tác nhân bị từ chối (một người đang điều khiển trình duyệt này), và bạn không giành được quyền khi tác nhân đang giữa một thao tác. Con trỏ và bàn phím được ánh xạ từ ảnh sang trang theo kích thước thấy lần cuối; đây không phải phát lại chính xác từng điểm ảnh. Khi bạn trả quyền, các tham chiếu phần tử mà tác nhân đang giữ bị thu hồi, nên nó phải xem lại trang trước thao tác tiếp theo. **Shift+Escape** trả quyền điều khiển bằng bàn phím.

Gateway và trình duyệt của nó chạy trên máy lưu trữ extension. Ở cửa sổ remote đó là máy remote: chế độ xem hiển thị ảnh từ máy đó, và cửa sổ trình duyệt có giao diện sẽ mở trên màn hình của máy đó, có thể không phải màn hình bạn đang nhìn.

## Settings

`codemcp.browser.privateMode` và `codemcp.browser.agentMode` (`headless` mặc định | `headed`), `codemcp.browser.allowPrivateNetwork` (mặc định tắt: đích private và loopback bị từ chối, thực thi bằng proxy lọc) và `codemcp.providers.verifyInContext`. Command Palette: **CodeMCP: Test Browser**, **Close All Browser Sessions** và các lệnh của Browser hub (hồ sơ, phiên, viewer). Không có gì tự khởi động trình duyệt.

## Những tính năng đã triển khai

- **Session:** tối đa 3 đồng thời, 2 mỗi caller. Session thuộc principal mở nó, caller khác nhận `no such browser session`. Gắn workspace activation và đóng khi lease đổi/kết thúc (kiểm tra mỗi 0,5 giây và mỗi call). Session là trình duyệt do CodeMCP khởi động; trình duyệt và tab của người dùng không bao giờ được attach/adopt.
- **Profile:** phiên riêng tư dùng profile **tạm** được xóa khi đóng; riêng provider sign-in dùng một profile cố định chung tại `browser-profiles/auth/managed-agents`; **Forget** chỉ xóa cookie đăng nhập của account đó khỏi profile này.
- **Vị trí hoạt động:** gateway tự điều khiển Camoufox qua automation pipe (journal, fencing, approval); không có cổng debug mạng. Đích private và loopback bị từ chối trừ khi owner cho phép.
- **Approval:** `browser_open`/`browser_navigate` thuộc `network`, `browser_click`/`browser_type` thuộc `control`, phải được duyệt và hiển thị URL/element. Snapshot/screenshot/close không hỏi.
- **URL policy:** chỉ `http`/`https` không chứa username/password. Từ chối `file:`, `chrome:`, `devtools:`, `javascript:`, `data:`, `view-source:` trước khi mở. Provider tab giới hạn trong origin provider.
- **Đăng nhập:** người dùng thao tác thủ công. Không cho type vào password field và không đọc password; không tự giải CAPTCHA/MFA/passkey/bot-check, không import/export cookie, không đọc cookie/storage.
- **Nội dung không tin cậy:** snapshot/screenshot đánh dấu `[UNTRUSTED WEB CONTENT ...]` và `untrusted:true`. Prompt injection từ web chỉ được giảm nguy cơ bằng nhãn và approval, không thể ngăn hoàn toàn.
- **Telemetry:** URL trong tool result bỏ query/fragment; audit chỉ lưu fingerprint argument; error không chứa nội dung trang, URL hoặc local path.

## Account tabs

ChatGPT Web qua đường chat task thường do **người dùng thao tác**. CodeMCP chỉ đọc một vài boolean (composer/login form/challenge có đang hiện không, host) để báo privacy mode/sign-in status. Không trích xuất nội dung hội thoại. Xem [Chat tasks](chat-tasks-and-managed-agents.md) và [Điều khoản](../concepts/provider-terms.md).

## Managed ChatGPT Web driver

(Backend managed Gemini Web dùng cùng driver với site adapter riêng; xem [agent backends](agent-backends.md).)

Managed subagent có thể dùng **Temporary Chat** trong tab được quản lý bởi `codemcp-web-agent` (adapter ChatGPT `web_agent::sites::chatgpt`), chỉ sau khi user opt-in rõ ràng. Flow:

1. Mở `https://chatgpt.com/?temporary-chat=true`, đóng onboarding và xác minh môi trường mới: session đăng nhập (`/api/auth/session`), **chính xác một** composer, Temporary Chat URL, **không có turn cũ**.
2. Với mỗi turn, nếu cần chọn model/effort rồi xác minh, xóa composer, nhập `@<Connector>` bằng input event thật. Đợi menu gợi ý, chỉ Enter sau khi thấy mục connector (Enter sớm sẽ gửi message), xác nhận có đúng **một mention chip** với display name đã cấu hình.
3. Nhập prompt và kiểm tra text khớp hoàn toàn. Click **Send** đúng một lần, xác minh ChatGPT đã nhận rồi đợi final answer ổn định (text không đổi **1,5 giây** và completion action hiển thị). Follow-up dùng cùng chat, cancel dừng generation và đóng tab.

**Preflight/check connector** chỉ mở Temporary Chat, kiểm tra sign-in/account name/email để trả kết quả tức thời (không lưu), nhập `@<Connector>` và chọn menu item, báo mention `Verified`/`NotFound`/`Ambiguous`/`Unknown` và tên attribute của phần tử, rồi xóa composer. **Không nhấn Send**.

**Fail closed** nếu có challenge/CAPTCHA, trang login, session hết hạn, redirect khỏi `chatgpt.com`, rate limit, nhiều composer, chat “fresh” đã có turn, mention thiếu/trùng/rơi mất, prompt bị thay, hoặc Send không chứng minh được đã kích hoạt/được nhận (`SubmissionAmbiguous`). Prompt ambiguous **không được gửi lại**. User đóng tab → upstream failure.

Driver không giải/bypass CAPTCHA, nhập credential/MFA/passkey, đọc cookie/token/storage hay copy browser state. Prompt/answer không được ghi log. Answer trích từ trang **chỉ là diagnostic**; kết quả có thẩm quyền của managed agent là completion call của nó.

Selector nằm trong `crates/web-agent/src/sites/chatgpt/{selectors.rs,scripts.rs,js/}`, được điều chỉnh theo live site; DOM đổi có thể làm lỗi composer/Send/Stop/turn/mention/completion. Khi contract sai, trả `ui_contract`, `connector_mismatch` hoặc `completion_ambiguous`, không đoán thành công.

Driver có test trên fixture local `crates/web-agent/tests/fixtures/chatgpt_mock.html` bằng Camoufox thật; origin override chỉ cho test. **Không chạy test tự động trên chatgpt.com thật.**

## Giới hạn gateway duy nhất

Gateway, các browser session của nó và active workspace có phạm vi **mỗi host máy**. Local window và Remote-WSL window có gateway/session riêng.

## Phạm vi kiểm thử

Camoufox thật với site local qua Manager và gateway thật (navigate/read/click/type/screenshot, cleanup, hai principal cách ly, password refusal, URL policy, proxy private-network, limits, generation fencing, crash, profile và viewer); gateway thật test approvals/NotActive/handoff/`Unavailable` khi thiếu Camoufox. **Chưa kiểm thử** remote browser session, SSH/Dev Containers hoặc provider site thật (đăng nhập chỉ do người dùng làm, trong profile Camoufox có giao diện).

Các harness kiểm thử cần Camoufox giữ archive đã xác minh tại `<repo>/.local/camoufox-cache` (`CODEMCP_ASSET_CACHE`), nên lần chạy sau không tải lại; Asset Manager vẫn băm archive trong cache và so với digest GitHub công bố.

## Tab managed agent

Managed agent mở **một tab cách ly mỗi attempt** dưới owner hệ thống `managed-agents`, gắn workspace generation, trên Camoufox.

Mọi managed backend chạy trên trình duyệt Camoufox của CodeMCP, trong một profile `managed-agent` bền vững dùng chung cho mọi account provider (`auth/managed-agents` trong thư mục browser-profiles của gateway, `browser_*` không thể truy cập). Các attempt của một account là các cửa sổ của **một** Camoufox sở hữu profile đó; Camoufox đóng cùng attempt cuối và nhả profile. **Sign in** mở profile trong cửa sổ hiển thị bất kể profile ưu tiên chế độ nào; sau đó các managed attempt theo ưu tiên của profile (cửa sổ nền hoặc hiển thị). Profile đang chạy giữ nguyên chế độ cửa sổ lúc khởi động: sign-in hiển thị bị từ chối khi attempt đang chạy nền và ngược lại, thay vì tự đổi thứ bạn thấy. Không có gì khác được khởi động khi thiếu Camoufox hoặc profile đang được dùng.
