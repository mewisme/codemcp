# Lưu trữ, nâng cấp và khôi phục

**Ngôn ngữ:** [English](../../reference/storage.md) · **Tiếng Việt**.

CodeMCP **không ghi trạng thái riêng của nó vào repository**. Mọi state nằm trong vị trí theo người dùng do extension sở hữu.

| Dữ liệu | Nơi lưu | Lưu ý |
| --- | --- | --- |
| Coordinator DB, gateway endpoint files | Windows `%LOCALAPPDATA%\CodeMCP\coordination`; macOS `~/Library/Application Support/CodeMCP/coordination`; Linux `$XDG_STATE_HOME/codemcp` hoặc `~/.local/state/codemcp` | Chỉ disk local; quyền owner-only; `endpoint.json` (IPC token) và `mcp-endpoint.json` (URL MCP cục bộ và system bearer token; chỉ còn URL khi bạn đã [tắt system token](../connections/local-http.md#chuyển-khỏi-system-token)) ghi lại khi gateway start |
| Memory | Workspace host `globalStorage/.../memory/<workspace identity>.sqlite` | Mỗi workspace identity một DB |
| Chat tasks | Workspace host `.../agents/<workspace identity>.sqlite` | Preview prompt, state, reply untrusted, privacy mode, attempts |
| Managed agents | `managed-agents.db` trong state dir (agent, attempt, event, usage, checkpoint, session tombstone) và, trong `managed/`, `config.json`, `backends/<id>.json` và `endpoints.json` ([cấu hình](configuration.md#thiết-lập-managed-agent)) | Không lưu transcript model (hội thoại của agent model API chỉ nằm trong bộ nhớ); API key không bao giờ lưu ở đây (chỉ secret storage của editor và bộ nhớ gateway) |
| Permission mode/account status | `permissions.json`, `accounts.json` trong state dir | Theo workspace identity, mặc định Ask for Approval; status account (đăng nhập của backend web) không lưu credential |
| Bearer tokens | `tokens.json` trong state dir: tên, quyền, kết nối, hạn, thời điểm thu hồi và dùng gần nhất của từng [token được quản lý](../connections/local-http.md#bearer-token), mã băm của bí mật (không bao giờ lưu bí mật), việc system token còn được chấp nhận hay không và Bearer có được chấp nhận hay không | File hỏng thì mọi token bị từ chối cho đến khi bạn reset |
| OAuth | `oauth/config.json` và `oauth/oauth.db` | Cấu hình không secret; hash token, client, grant; chỉ có khi bật OAuth |
| Browser profiles | `browser-profiles/` trong state dir | Profile tạm theo session được xóa khi đóng; profile đăng nhập provider có thể **Forget** |
| Change journal | RAM của workspace host | Salted digest/author theo dòng edit; mất khi activation kết thúc |
| Stored output | `globalStorage/.../scratch/artifacts/host-<random>/` trên workspace host | Output masked, quyền file 0600/dir 0700, tối đa 8 MiB/file, 64 MiB tổng, 1 giờ; xóa khi activation/host kết thúc, dọn thư mục crash sau 24h |
| AST cache | RAM workspace host | Tối đa 64 parse và khoảng 64 MiB, reset theo activation |
| Telegram | `telegram.db` (SQLite, WAL) trong thư mục state: cài đặt, tài khoản đã ghép (id dạng số, tên hiển thị, vai trò), quyền từng tài khoản, tùy chọn thông báo, phiên ghép đôi (chỉ băm SHA-256 của mã), con trỏ poll, outbox có giới hạn (tóm tắt đã làm sạch, tối đa 500 dòng, xóa sau một ngày) và nhật ký hoạt động có giới hạn | chỉ có khi đã dùng Telegram; không bao giờ chứa token bot, mã ghép đôi hay nội dung chat; token bot nằm trong secret storage của editor |
| Secrets (OpenAI key, Cloudflare token, token bot Telegram) | SecretStorage của editor trên máy UI local | Không lưu settings/logs/file |
| Settings | Editor settings `codemcp.*` | Machine scope với path/credential reference |

## Nâng cấp

- Mỗi SQLite DB có `PRAGMA user_version`; mở DB idempotent: tạo file mới hoặc dùng file đã đúng version, test mở lặp.
- DB được ghi bởi **phiên bản mới hơn** sẽ bị từ chối rõ ràng và **không downgrade/ghi lại** (memory, agents, coordinator). Dùng extension mới hơn hoặc di chuyển file cũ ra nơi khác.
- DB thuộc workspace identity khác sẽ bị từ chối.
- Coordinator DB hỏng được cách ly thành `coordinator.db.corrupt-*` và tạo lại; generation mới cao hơn generation từng dùng để stale call không thể trúng lease mới.
- Agents DB hỏng sẽ báo lỗi và giữ nguyên để người dùng tự quyết định. Memory DB dùng đường mở tương tự nhưng chưa có test cho file corrupt. Schema trong một version tương thích ngược; không tự rollback migration, nên backup DB trước khi downgrade.
- Các component khác version/protocol **không kết nối với nhau**; UI và Diagnostics hiện `incompatible`.

## Backup, export và import

- **Memory:** **CodeMCP: Manage Memory…** xuất JSON do người dùng chọn, import có validate lại (skip credential, đánh dấu unverified), adopt durable entries từ `memory.sqlite` của workspace khác (chỉ đọc DB nguồn).
- **Skills:** File thường ở project/personal skill directory; CodeMCP không sửa, không có installer.
- **Agents:** History có thể bỏ; muốn backup thì copy SQLite khi editor đã đóng.
- Copy trực tiếp SQLite file trong WAL mode chỉ chắc chắn nhất khi editor **đóng**.

## Cài mới và phục hồi

1. Cài extension và Trust workspace; local tools không cần cài phần mềm riêng.
2. Với tunnel: chạy **OpenAI Tunnel: Set ID and API Key…** hoặc **Cloudflare: Set Named Tunnel Token…**. Connector Cloudflare có sẵn; Local MCP HTTP tắt cho đến khi bật `codemcp.localHttp.enabled`. Khi đổi máy, phải nhập lại secrets, chúng không được tự sync.
3. Khi state bị mất/stale: đóng editor rồi xóa state dir. Mất lịch sử activation; xóa memory/agent DB làm mất riêng dữ liệu đó.
4. Thu hồi quyền truy cập: dùng lệnh **Remove…** của credential, tắt tunnel hoặc đóng browser session; thu hồi bearer token được quản lý ở tab Bearer tokens. System token được tạo mới sau mỗi gateway restart (lệnh **Restart Gateway**); token được quản lý vẫn còn sau restart.