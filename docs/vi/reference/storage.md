# Lưu trữ, nâng cấp và khôi phục

**Ngôn ngữ:** [English](../../reference/storage.md) · **Tiếng Việt**.

CodeMCP **không ghi trạng thái riêng của nó vào repository**. Mọi state nằm trong vị trí theo người dùng do extension sở hữu.

| Dữ liệu | Nơi lưu | Lưu ý |
| --- | --- | --- |
| Coordinator DB, gateway endpoint files | Windows `%LOCALAPPDATA%\CodeMCP\coordination`; macOS `~/Library/Application Support/CodeMCP/coordination`; Linux `$XDG_STATE_HOME/codemcp` hoặc `~/.local/state/codemcp` | Chỉ disk local; quyền owner-only; `endpoint.json` (IPC token) và `mcp-endpoint.json` (URL MCP cục bộ và system bearer token; chỉ còn URL khi bạn đã [tắt system token](../connections/local-http.md#chuyển-khỏi-system-token)) ghi lại khi gateway start |
| Memory | Workspace host `globalStorage/.../memory/<workspace identity>.sqlite` | Mỗi workspace identity một DB |
| Model endpoint và định tuyến | `model-api/endpoints.json` trong state dir ([cấu hình](configuration.md#cài-đặt-subagent)) | Không có bí mật: API key và giá trị header chỉ nằm trong secret storage của editor và bộ nhớ gateway |
| Cài đặt subagent | `subagent/config.json` trong state dir | Bật hay tắt, trần scope, budget, số lượt chạy cùng lúc, đường dẫn bị cấm |
| Lượt chạy subagent | Bộ nhớ gateway, không bao giờ ghi ra đĩa | Bị quên khi gateway khởi động lại, kể cả kết quả |
| Permission mode | `permissions.json` trong state dir | Theo workspace identity, mặc định Ask for Approval |
| Bearer tokens | `tokens.json` trong state dir: tên, quyền, kết nối, hạn, thời điểm thu hồi và dùng gần nhất của từng [token được quản lý](../connections/local-http.md#bearer-token), mã băm của bí mật (không bao giờ lưu bí mật), việc system token còn được chấp nhận hay không và Bearer có được chấp nhận hay không | File hỏng thì mọi token bị từ chối cho đến khi bạn reset |
| OAuth | `oauth/config.json` và `oauth/oauth.db` | Cấu hình không secret; hash token, client, grant; chỉ có khi bật OAuth |
| Browser profiles | `browser-profiles/` trong state dir | Profile tạm theo session được xóa khi đóng; profile `tool-persisted` được giữ lại, cùng cookie và phiên đăng nhập của các trang bạn dùng trong đó |
| File của browser | `browser-artifacts/` trong state dir | `uploads` và `cookies` chứa file bạn đặt vào cho các browser tool; `exports` chứa storage state đã export (giá trị cookie và storage) và file HAR |
| Lịch sử lệnh gọi | `trace/` trong state dir: `trace.db` và `trace-payload.db` | Mọi tool call, kèm input và kết quả đã mask trừ khi chỉ ghi metadata ([Activity](../guides/activity-and-call-history.md)); với cửa sổ remote thì nằm trên máy remote |
| Chế độ danh sách tool | `mcp-mode` trong state dir | MCP client nhận danh sách tool ở dạng nào |
| Danh sách tool của client | `client-catalogs.json` trong state dir | Mỗi client lấy danh sách tool nào lần gần nhất, để nhắc làm mới connector |
| Upstream server | `capability-trust.json`, `capability-profiles.json` và `capability-servers/` trong state dir | Digest của định nghĩa server bạn đã tin cậy, capability profile đã chọn, và thư mục làm việc của các stdio server cấp người dùng |
| Chuyển workspace | `workspace-switch.json` trong state dir | Các client còn phải được báo rằng active workspace đã đổi |
| Plan mode | `plan-sessions.json` trong state dir | Các MCP session đang ở plan mode |
| Work plan | `globalStorage/.../plans/<workspace identity>.sqlite` trên workspace host | Mỗi workspace identity một DB |
| Chương trình tải về | `globalStorage/.../assets/` (Bun, Python), `browser/` (Camoufox) và `grammars/` trên workspace host | Được tải lại khi cần ([Runtimes & Assets](../guides/runtimes-and-assets.md)) |
| Change journal | RAM của workspace host | Salted digest/author theo dòng edit; mất khi activation kết thúc |
| Stored output | `globalStorage/.../scratch/artifacts/host-<random>/` trên workspace host | Output masked, quyền file 0600/dir 0700, tối đa 8 MiB/file, 64 MiB tổng, 1 giờ; xóa khi activation/host kết thúc, dọn thư mục crash sau 24h |
| AST cache | RAM workspace host | Tối đa 64 parse và khoảng 64 MiB, reset theo activation |
| Telegram | `telegram.db` (SQLite, WAL) trong thư mục state: cài đặt, tài khoản đã ghép (id dạng số, tên hiển thị, vai trò), quyền từng tài khoản, tùy chọn thông báo, phiên ghép đôi (chỉ băm SHA-256 của mã), con trỏ poll, outbox có giới hạn (tóm tắt đã làm sạch, tối đa 500 dòng, xóa sau một ngày) và nhật ký hoạt động có giới hạn | chỉ có khi đã dùng Telegram; không bao giờ chứa token bot, mã ghép đôi hay nội dung chat; token bot nằm trong secret storage của editor |
| Secrets (OpenAI key, Cloudflare token, token bot Telegram) | SecretStorage của editor trên máy UI local | Không lưu settings/logs/file |
| Settings | Editor settings `codemcp.*` | Machine scope với path/credential reference |

## Nâng cấp

- Mỗi SQLite DB có `PRAGMA user_version`; mở DB idempotent: tạo file mới hoặc dùng file đã đúng version, test mở lặp.
- DB được ghi bởi **phiên bản mới hơn** sẽ bị từ chối rõ ràng và **không downgrade/ghi lại** (memory, coordinator). Hãy cập nhật extension rồi reload window. Với coordinator DB, sidebar, status bar, bảng hoạt động và Diagnostics hiện **Cần cập nhật CodeMCP** (`schema_newer`), và CodeMCP ngừng thử lại cho đến khi bạn chọn **Thử lại** hoặc reload.
- DB thuộc workspace identity khác sẽ bị từ chối.
- Coordinator DB hỏng được cách ly thành `coordinator.db.corrupt-*` và tạo lại; generation mới cao hơn generation từng dùng để stale call không thể trúng lease mới.
- Memory DB hỏng sẽ báo lỗi và giữ nguyên để người dùng tự quyết định (trường hợp này chưa có test). Schema trong một version tương thích ngược; không tự rollback migration, nên backup DB trước khi downgrade.
- Các component khác version/protocol **không kết nối với nhau**; UI và Diagnostics báo kết nối thất bại và nêu lý do.

### Model endpoint của các bản trước

Các bản trước giữ model endpoint và cài đặt agent trong `managed/` ở state dir, còn lịch sử agent trong `managed-agents.db`. Ở lần khởi động đầu tiên, bản này tiếp nhận model endpoint, định tuyến và những cài đặt còn áp dụng, rồi ghi vào `model-api/endpoints.json` và `subagent/config.json`. Key của bạn vẫn nằm trong secret storage của editor với tên cũ.

Các file cũ được để nguyên trên đĩa và không còn được dùng sau lần khởi động đầu tiên đó. Bạn có thể tự xóa `managed/` và `managed-agents.db` khi bản mới đã chạy tốt.

> [!WARNING]
> Đừng xóa `managed/endpoints.json` trước lần khởi động đầu tiên của bản mới: bạn sẽ mất endpoint và định tuyến.

### Database chat task của các bản trước

Các bản trước giữ mỗi workspace một database chat task, `agents/<workspace identity>.sqlite` trong global storage của extension trên workspace host. Các file này được để nguyên trên đĩa và không còn được mở. Bạn có thể tự xóa chúng.

### Profile trình duyệt đã đăng nhập của các bản trước

Các bản trước có thể đăng nhập ChatGPT và Gemini trong một profile trình duyệt dùng chung, `browser-profiles/auth/managed-agents` ở state dir, và giữ trạng thái các tài khoản đó trong `accounts.json`. Cả hai được để nguyên trên đĩa và không còn được dùng, và không tool nào mở được profile đó. **Profile này vẫn còn cookie đăng nhập.** CodeMCP không tự xóa nó. Muốn gỡ, hãy mở **Control Center → Browser → Profiles** và xóa **Profile đăng nhập của phiên bản trước**; thao tác này hỏi trước, bị từ chối khi một trình duyệt đang mở profile đó, và xóa thư mục cùng các phiên đăng nhập ChatGPT và Gemini đã lưu. `accounts.json` có thể tự xóa bằng tay.

### Cài đặt bị hỏng hoặc mới hơn

Nếu cài đặt model endpoint hoặc subagent bị hỏng, hoặc do phiên bản mới hơn ghi, CodeMCP không thay chúng bằng giá trị mặc định. Model API không dùng được và trang Subagent nêu lý do, cho đến khi bạn sửa hoặc khôi phục file, hoặc cài phiên bản mới hơn.

## Backup, export và import

- **Memory:** **CodeMCP: Manage Memory…** xuất JSON do người dùng chọn, import có validate lại (skip credential, đánh dấu unverified), adopt durable entries từ `memory.sqlite` của workspace khác (chỉ đọc DB nguồn).
- **Skills:** File thường ở project/personal skill directory; CodeMCP không sửa, không có installer.
- **Model endpoint:** copy `model-api/endpoints.json` khi editor đã đóng. File không chứa key.
- Copy trực tiếp SQLite file trong WAL mode chỉ chắc chắn nhất khi editor **đóng**.

## Cài mới và phục hồi

1. Cài extension và Trust workspace; local tools không cần cài phần mềm riêng.
2. Với tunnel: chạy **OpenAI Tunnel: Set ID and API Key…** hoặc **Cloudflare: Set Named Tunnel Token…**. Connector Cloudflare có sẵn; Local MCP HTTP tắt cho đến khi bật `codemcp.localHttp.enabled`. Khi đổi máy, phải nhập lại secrets, chúng không được tự sync.
3. Khi state điều phối bị hỏng hoặc stale: đóng mọi cửa sổ editor trên host đó, rồi chuyển `coordinator.db`, `coordinator.db-wal` và `coordinator.db-shm` ra khỏi state dir. Chỉ các file này chứa state điều phối. Bạn mất lịch sử activation, bản ghi các lệnh gọi đã xong (dùng để không chạy lại một lệnh gọi bị lặp), và việc workspace bị chặn do một thao tác chưa rõ kết quả; vì vậy hãy kiểm tra trước xem thao tác đó đã có tác động chưa.

   **Đừng** xóa cả state dir vì việc này. Làm vậy còn xóa, trên host đó:
   - mọi bearer token được quản lý, cùng toàn bộ cài đặt, client và grant OAuth, nên từng client phải kết nối lại;
   - các profile trình duyệt đã lưu cùng cookie và phiên đăng nhập, và các file trong `browser-artifacts/`;
   - permission mode của mọi workspace (trở về Ask for Approval);
   - cài đặt Telegram và các tài khoản đã ghép;
   - model endpoint cùng định tuyến, và cài đặt subagent;
   - lịch sử lệnh gọi và cài đặt ghi lịch sử;
   - các định nghĩa upstream server đã tin cậy, lựa chọn capability profile và chế độ danh sách tool.

   Bí mật trong secret storage của editor, memory và work plan không nằm trong thư mục đó. Xóa memory DB chỉ làm mất riêng dữ liệu đó.
4. Thu hồi quyền truy cập: dùng lệnh **Remove…** của credential, tắt tunnel hoặc đóng browser session; thu hồi bearer token được quản lý ở tab Bearer tokens. System token được tạo mới sau mỗi gateway restart (lệnh **Restart Gateway**); token được quản lý vẫn còn sau restart.

## Gỡ cài đặt

Gỡ extension chỉ xóa chương trình. Dữ liệu của nó vẫn nằm trên đĩa: thư mục state và global storage của extension (cả hai có trong bảng ở trên), gồm browser profile kèm phiên đăng nhập, lịch sử gọi tool và các chương trình đã tải (riêng Camoufox khoảng 2,6 GB). Key và token vẫn nằm trong secret storage của editor.

Để xóa dữ liệu, chạy **CodeMCP: Xóa dữ liệu cục bộ** trước khi gỡ. Lệnh nêu tên hai thư mục và hỏi trước. Sau đó nó dừng CodeMCP trong cửa sổ, xóa cả hai thư mục và xóa các key, token đã lưu. Dự án và cài đặt của editor không bị đụng tới.

- Lệnh bị từ chối khi một cửa sổ editor khác đang dùng CodeMCP trên máy đó, và khi `CODEMCP_STATE_DIR` được đặt: khi ấy hãy tự xóa các thư mục.
- File còn đang được dùng sẽ được giữ lại và nêu tên trong kết quả, ví dụ trên Windows là bản sao native module của CodeMCP. Xóa nó sau khi đóng editor.
- Lệnh tác động lên host đang chạy extension của cửa sổ. Trong cửa sổ Remote đó là máy từ xa, và mỗi editor, mỗi profile có global storage riêng.
- Gỡ extension trước khi reload cửa sổ, nếu không CodeMCP sẽ tạo dữ liệu mới.

Nếu extension đã bị gỡ, hãy đóng mọi cửa sổ editor rồi tự xóa hai thư mục. Thư mục global storage là `User/globalStorage/mewisme.codemcp` trong thư mục dữ liệu của editor (Windows: `%APPDATA%\Code\User\globalStorage\mewisme.codemcp`).
