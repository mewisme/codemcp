# Telegram

<p align="center"><strong>Ngôn ngữ:</strong> <a href="../../integrations/telegram.md">English</a> · Tiếng Việt</p>

Telegram là một **cuộc trò chuyện riêng tư 1:1** với bot của chính bạn. Nó báo cho bạn biết CodeMCP đang làm gì và cho phép xem vài thông tin an toàn khi bạn không ngồi trước trình soạn thảo. Mọi thứ được quản lý hoàn toàn trong **VS Code → CodeMCP Control Center → Integrations → Telegram**. Mặc định tính năng này **tắt**.

Telegram không phải là một transport MCP. Nó không chạy công cụ, không thể thay đổi bất kỳ cài đặt nào và không có endpoint công khai: gateway chỉ gọi HTTPS đi ra tới Telegram Bot API (long polling).

## Là gì và không là gì

| Là | Không là |
| --- | --- |
| Cuộc trò chuyện riêng giữa một tài khoản Telegram và bot của bạn | Nhóm, kênh, supergroup, chat business hay inline bot (các cập nhật này bị bỏ qua, không trả lời) |
| Thông báo dựa trên sự kiện thật của gateway | Hook CI hay release (CodeMCP không có nguồn sự kiện như vậy) |
| Bảng điều khiển bằng nút: `/menu` mở một tin nhắn mà bạn điều hướng bằng cách chạm, cùng giám sát chỉ-đọc (`/status`, `/workspace`, `/agents`, `/operations`, `/recent`, `/usage`, `/connections`) | Shell từ xa, cách duyệt lệnh gọi công cụ, hay nơi đổi cài đặt |
| Ghép đôi do bạn thực hiện trong VS Code, bằng một mã | Ghép đôi chỉ bằng cách quét mã QR |

Chat với bot Telegram **không được mã hóa đầu cuối**: máy chủ Telegram đọc được nội dung bot gửi. CodeMCP chỉ gửi tóm tắt metadata ngắn (tên công cụ, trạng thái, số lượng). Không bao giờ gửi nội dung tệp, đầu ra lệnh, log, đường dẫn, chi tiết phê duyệt, payload trace hay mã ghép đôi.

## Thiết lập bot

1. Trong Telegram mở [@BotFather](https://t.me/BotFather), gửi `/newbot` và làm theo hướng dẫn. Sao chép token được cấp.
2. Trong VS Code mở **CodeMCP → Integrations → Telegram → Overview** và chọn **Configure token**. Dán token vào. Token được lưu trong SecretStorage của VS Code và chỉ nằm trong bộ nhớ của gateway. Nó không bao giờ được ghi vào cài đặt, cơ sở dữ liệu, log hay trace.
3. Bật **Enable**. Trạng thái chuyển `Starting` rồi `Connected as @yourbot` khi Telegram xác nhận token. Chỉ lưu token thì không bao giờ hiển thị là đã kết nối.

Nếu bot đã có webhook (do công cụ khác đặt), trang hiển thị xung đột. Chỉ dùng **Remove webhook** khi bạn muốn CodeMCP tiếp quản bot; CodeMCP không bao giờ tự gỡ webhook.

## Ngôn ngữ của bot

Bot trả lời và thông báo bằng **tiếng Anh hoặc tiếng Việt**. Lần đầu extension liên kết với gateway, bot lấy ngôn ngữ của chính CodeMCP (cài đặt `codemcp.language`, hoặc ngôn ngữ của editor khi đặt `auto`); sau đó bạn tự quyết định. Đổi trong **Telegram → Overview → Bot language**. Cài đặt áp dụng cho mọi tài khoản, cho câu trả lời, nhãn nút và thông báo, và editor không bao giờ ghi đè lại. Khi chưa chọn ngôn ngữ, bot dùng ngôn ngữ mà Telegram báo cho người đó.

## Ghép đôi một tài khoản

Ghép đôi dùng **một mã duy nhất**. Không có mã PIN thứ hai.

1. Mở **Pairing** và chọn **Generate code**. Trang hiển thị mã QR, mã, **Copy Code**, **Copy Link** và **Open Telegram**. Mã có hiệu lực năm phút và chỉ dùng một lần.
2. Trên Telegram (điện thoại hoặc máy tính), mở liên kết (hoặc quét mã QR) rồi nhấn **Start**. Hoặc gửi `/start <mã>` hay `/code <mã>` cho bot. Chỉ quét thì không gửi gì cả: Telegram yêu cầu bạn nhấn Start.
3. Yêu cầu xuất hiện trong VS Code ở trạng thái **pending** cùng tên Telegram, `@username`, user id dạng số và chat id riêng, và một trang xem xét tự mở. Chưa có gì được ghép đôi.
4. Nhấn **Approve** hoặc **Deny** trong VS Code.
   * **Approve** ghép đôi tài khoản đó, dùng hết mã đối với mọi người và vô hiệu hóa mọi yêu cầu đang chờ khác. Tài khoản đầu tiên có vai trò `viewer`.
   * **Deny** chỉ từ chối người dùng Telegram đó đối với mã đó. Đây không phải lệnh cấm: người khác vẫn dùng được mã, và sau khi bạn tạo mã mới, chính người đó có thể yêu cầu lại.
5. Đóng trang xem xét, để mã hết hạn, hay không có cửa sổ VS Code nào đều không bao giờ tự duyệt. Yêu cầu vẫn ở trạng thái pending đến khi hết hạn, và bạn có thể mở lại từ trang Pairing.

Telegram không cho CodeMCP biết: mẫu thiết bị, hệ điều hành, địa chỉ IP, hay thiết bị nào của người đó đã gửi tin. Trang xem xét ghi **Not available from Telegram** thay vì đoán. Cùng một tài khoản Telegram trên điện thoại và máy tính là một danh tính.

## Tài khoản, vai trò và quyền

**Accounts** liệt kê các tài khoản đã ghép. Bạn có thể đổi vai trò, tắt/bật một tài khoản hoặc **Revoke**. Tắt hoặc thu hồi có hiệu lực ngay ở tin nhắn kế tiếp và với mọi việc đã xếp hàng.

| Vai trò | Quyền cao nhất |
| --- | --- |
| `viewer` | help, status, workspace, agents, operations |
| `operator` | thêm danh sách phê duyệt, lệnh gọi gần đây, mức sử dụng, trạng thái kết nối, dừng và hủy agent (cần bật riêng) |
| `owner` | thêm chẩn đoán (`/health`) và danh sách tài khoản đã ghép (`/accounts`) |

Một lệnh chỉ chạy khi **tất cả** điều kiện sau đúng: Telegram được bật và bot đã xác minh, chat là riêng tư và người gửi chính là người dùng của chat, tài khoản đã ghép và đang bật cho bot này, tính năng được bật toàn cục, vai trò cho phép và quyền riêng của tài khoản cho phép. Không thể bật thứ nằm ngoài danh sách: **Features** hiển thị các mục chưa hỗ trợ (`/logs`, `/execute`, khởi động agent, duyệt từ Telegram) là không khả dụng kèm lý do.

| Lệnh | Hiển thị | Mặc định |
| --- | --- | --- |
| `/menu` (và `/start`) | Màn hình chính: tóm tắt một dòng và một nút cho mọi thứ bạn được dùng | bật |
| `/help`, `/help <lệnh>` | Các lệnh bạn được dùng và cách mỗi lệnh hoạt động | bật |
| `/status` | Phiên bản gateway, có workspace đang hoạt động không, số cửa sổ, thao tác đang chạy, agent, phê duyệt đang chờ | bật |
| `/workspace` | Tên workspace ngắn, không chứa đường dẫn, số lần kích hoạt và cửa sổ editor | bật |
| `/agents`, `/tasks` | Managed agent (có phân trang); chạm vào một agent để xem trạng thái, tuổi và lần thử | bật |
| `/operations` | Số lượng và các dòng ngắn của việc đang chạy | bật |
| `/me` | Vai trò của bạn và chính xác những gì cuộc trò chuyện này được làm; một nút sao chép ID Telegram của bạn | bật |
| `/notify`, `/mute` | Bạn đang đăng ký những gì; tạm dừng 1 giờ hoặc 8 giờ, hoặc bật lại. Thông báo bảo mật luôn được gửi | bật |
| `/ping` | Gateway có phản hồi không và có bao nhiêu cửa sổ editor đang kết nối | bật |
| `/approvals` | Công cụ nào đang chờ duyệt trong VS Code (không thể quyết định từ Telegram) | tắt, operator |
| `/recent` | Các lệnh gọi công cụ gần nhất: tên, kết quả, thời gian. Không bao giờ có tham số, đường dẫn hay đầu ra | tắt, operator |
| `/usage` | Số lượt gọi trong giờ và ngày qua, số lỗi, công cụ dùng nhiều | tắt, operator |
| `/connections` | Trạng thái HTTP cục bộ, tunnel, OAuth và managed agent. Không bao giờ có địa chỉ hay khóa | tắt, operator |
| `/health` | Kết nối bot, hàng đợi tin nhắn, yêu cầu ghép đôi, lỗi gọi công cụ | tắt, owner |
| `/accounts` | Ai đã ghép đôi và với vai trò nào (chỉ đọc) | tắt, owner |
| `/stop` | Liệt kê thao tác có thể dừng (và, khi bật *Hủy agent*, các agent đang hoạt động) sau các nút dùng một lần; chạm vào một mục sẽ hỏi xác nhận và chỉ bước xác nhận mới dừng | tắt, operator, cần xác nhận |

Lệnh Telegram không bao giờ sửa cài đặt, vai trò, quyền, thứ bạn đăng ký nhận, hay token. Việc duy nhất một người có thể đổi từ cuộc trò chuyện là **tạm dừng** thông báo không phải bảo mật của chính mình. `/settings` chỉ giải thích rằng phần còn lại nằm trong VS Code.

### Cuộc trò chuyện hoạt động ra sao

* **Một tin nhắn để điều hướng.** `/menu` gửi màn hình chính. Chạm vào một nút sẽ *sửa chính tin nhắn đó* thành màn hình kế tiếp, kèm **Làm mới**, **Menu** và (trên các màn hình giám sát) **Tự làm mới** ở dưới. Thông báo là các tin nhắn riêng; nút tắt của chúng mở màn hình dưới dạng tin nhắn mới để thông báo vẫn còn.
* **Tự làm mới.** **Tự làm mới** làm mới màn hình mỗi vài giây trong ba phút. Chạm **Dừng tự làm mới** hoặc bất kỳ nút nào khác sẽ kết thúc; nó cũng kết thúc khi tin nhắn không còn sửa được hoặc tài khoản mất quyền. Tối đa bốn tin nhắn tự làm mới mỗi cuộc trò chuyện.
* **Nút theo quyền.** Nút cho thứ bạn không được dùng sẽ không hiện, và nút cũ được kiểm tra lại khi chạm. Dừng luôn hỏi xác nhận trước.
* **Gõ `/`** liệt kê đúng các lệnh bạn được dùng, kèm mô tả một dòng bằng ngôn ngữ của bot. Danh sách được cập nhật khi chủ sở hữu đổi vai trò hoặc tính năng, khi tài khoản bị tắt và khi đổi ngôn ngữ. Người chưa ghép đôi chỉ thấy `/start` và `/help`.
* **Hồ sơ của bot** (văn bản trên cuộc trò chuyện trống và trang của bot) do CodeMCP đặt theo ngôn ngữ của bot.

## Thông báo

**Notifications** chọn, theo từng tài khoản, sự kiện nào được gửi, mức chi tiết (minimal, standard, detailed), gửi ngay, gom nhóm hay tắt tiếng, và giờ yên lặng tùy chọn. Giờ yên lặng hiển thị theo giờ địa phương của bạn; gateway lưu theo UTC. Thông báo bảo mật có thể đặt để bỏ qua giờ yên lặng.

Sự kiện đến từ trạng thái của chính gateway: có phê duyệt đang chờ, một lệnh gọi công cụ thất bại, workspace đang hoạt động thay đổi, một cửa sổ editor kết nối hoặc cửa sổ cuối cùng rời đi, một managed agent đổi trạng thái, và thông báo bảo mật (yêu cầu ghép đôi mới, token bị bot từ chối). Các nguồn khác được liệt kê là không khả dụng.

Trạng thái gửi là trung thực: **queued** (đã xếp hàng), **accepted by Telegram** (API chấp nhận), **failed** (ví dụ người dùng đã chặn bot) hoặc **unknown** (yêu cầu hết thời gian; không bao giờ tự gửi lại). CodeMCP không thể biết một người đã đọc tin hay chưa.

## Activity

**Activity** liệt kê yêu cầu ghép đôi, phê duyệt và từ chối, thu hồi, kết quả lệnh và lỗi gửi. Các mục không chứa nội dung chat, token hay mã.

## Đổi hoặc gỡ token

* **Đổi token** sang bot khác: CodeMCP cô lập tài khoản theo bot id. Các cặp ghép trước đó không được sao chép sang bot mới và mã ghép đôi đang mở bị vô hiệu.
* **Remove token** dừng polling ngay và xóa token. Tài khoản đã ghép được giữ lại và cần token để hoạt động trở lại.
* **Disable** dừng polling và hủy mã đang mở. Không xóa gì.
* Nếu Telegram từ chối token (đã thu hồi trong BotFather) trạng thái hiển thị **Auth failed**, polling dừng và bạn có thể dán token mới.

## Khắc phục sự cố

| Triệu chứng | Nguyên nhân có thể | Cách xử lý |
| --- | --- | --- |
| Trạng thái vẫn `Needs token` sau khi khởi động lại | Token nằm trong SecretStorage và được gửi lại khi VS Code liên kết với gateway | Tải lại cửa sổ; nếu vẫn vậy, đặt lại token |
| `Conflict: webhook active` | Công cụ khác đã đặt webhook cho bot này | Dùng **Remove webhook**, hoặc dùng bot khác |
| `Conflict` không có webhook | Chương trình khác đang polling cùng bot | Dừng nó; mỗi bot chỉ có một poller |
| Đã quét QR nhưng không có gì đến | Telegram yêu cầu nhấn **Start** | Nhấn Start, hoặc gửi `/start <mã>` |
| "Pairing code is not valid" | Hết hạn, đã dùng hoặc đã tạo lại | Tạo mã mới |
| Không có thông báo | Đang tắt tiếng, giờ yên lặng, chưa đăng ký sự kiện, hoặc người dùng đã chặn bot | Kiểm tra **Notifications** và **Activity** |

## Tóm tắt quyền riêng tư và bảo mật

* Chỉ chat riêng; lưu lượng nhóm, kênh, business và inline không bao giờ tới được một lệnh.
* Token bot nằm trong SecretStorage và bộ nhớ gateway. Cơ sở dữ liệu chỉ lưu băm của mã, không lưu mã.
* Ghép đôi luôn cần bạn phê duyệt cục bộ trong VS Code.
* Quản trị Telegram là một method chỉ dành cho cửa sổ của gateway. Nó không phải công cụ, resource hay prompt MCP, và `eval` không gọi được.
* Telegram là dịch vụ bên ngoài: đừng bật nhiều hơn mức bạn thấy thoải mái khi gửi tới đó.

Xem thêm [Bảo mật](../concepts/security.md) và [Lưu trữ](../reference/storage.md).
