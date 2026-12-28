# MCP endpoint — Local HTTP

**Ngôn ngữ:** [English](../../connections/local-http.md) · **Tiếng Việt**.

Endpoint HTTP tùy chọn phục vụ MCP tại `http://127.0.0.1:<port>/mcp` bằng **Streamable HTTP** (POST cho message, DELETE để kết thúc phiên legacy; GET bị từ chối). Nó **mặc định tắt**: không có listening socket, bearer token hoặc `mcp-endpoint.json`. Bật bằng setting machine-scoped `codemcp.localHttp.enabled` (hoặc **CodeMCP: Turn On Local MCP HTTP**). Extension đồng bộ setting với gateway khi kết nối hoặc khi setting thay đổi, nên nhiều cửa sổ cùng nhận một trạng thái.

Port ngẫu nhiên trừ khi đặt `CODEMCP_MCP_PORT`. Khi bật, gateway bind loopback, tạo bearer token ngẫu nhiên mới, rồi ghi nguyên tử thông tin kết nối vào `mcp-endpoint.json` trong thư mục state (chỉ owner trên Unix, thư mục riêng theo user trên Windows). Khi tắt: xóa file, đóng listener, những request còn tồn tại nhận `503`, thu hồi token và các phiên được token đó xác thực. **Bật lại luôn tạo token mới.** Nếu bind port hoặc ghi file thất bại, không để lại listener hoạt động và status nêu lý do.

Tắt/bật Local HTTP không ảnh hưởng IPC của gateway, OpenAI tunnel, Cloudflare tunnel hoặc OAuth origin. File `mcp-endpoint.json` còn sót sau crash được dọn ở lần khởi động. Dành cho test/CI, `CODEMCP_LOCAL_HTTP=1` có thể thiết lập trạng thái ban đầu; IPC gồm `localhttp.configure {enabled}` và `localhttp.status`; `gateway.info` chứa `localHttp`, `bindAddress` (null nếu tắt) và `transports`.

## Bearer token

Ngoài **system token** (do gateway sinh, đổi ở mỗi lần khởi động lại, ghi vào `mcp-endpoint.json`), bạn có thể tạo
**token được quản lý** ở **Control Center → Authentication → Bearer tokens**, mỗi ứng dụng một token, để giới hạn và thu
hồi riêng từng cái. Mỗi token có danh tính audit riêng (`token:<id>`). Chúng dùng cho endpoint cục bộ, Cloudflare Quick
Tunnel và Cloudflare Named Tunnel ở chế độ OAuth; OpenAI tunnel và Cloudflare Access không bị ảnh hưởng. Token chỉ hoạt
động khi công tắc **Bearer token** ở tab Sign-in đang bật (xem [phương thức xác thực](oauth.md#phương-thức-xác-thực)).
Tạo token không bao giờ đổi công tắc này.

* **Tạo.** Nút tạo token mở một [tab trình sửa biểu mẫu](../guides/editor-ui.md#tab-trình-sửa-biểu-mẫu), và việc tạo được xác
  nhận sau khi xem lại quyền của token. Đặt tên ứng dụng và chọn **kết nối** (**Local**, **Quick Tunnel**, **Cloudflare Named Tunnel**), **quyền** (`read`,
  `write`, `execute`, `network`, `control`) và **thời hạn**: 24 giờ (mặc định, với `read` trên kết nối cục bộ), 7 ngày,
  30 ngày hoặc ngày giờ tùy chọn, xa nhất 366 ngày. Giá trị đầy đủ (`cmcp_…`) chỉ hiện một lần trong hộp thoại có nút sao
  chép. Chỉ lưu mã băm nên không đọc lại được. Tối đa 64 bản ghi.
* **Quyền qua Named Tunnel cấp riêng.** Token chỉ vào được Named Tunnel khi được chọn **Cloudflare Named Tunnel**: quyền
  Quick Tunnel không kéo theo, token tạo trước đó không tự có, và system token không bao giờ dùng được ở đó.
* **Token làm được gì.** Quyền còn bị giới hạn bởi kết nối (Quick Tunnel từ xa chỉ cho `read`) và bởi chế độ quyền của
  workspace; vẫn phải qua phê duyệt. Danh sách cho biết quyền đang có hiệu lực, và token không có quyền nào thì không tạo
  được.
* **Sửa.** Đổi tên, hoặc đổi quyền, kết nối và thời hạn. Việc thu hẹp áp dụng ngay cho phiên đang mở. Thêm quyền hoặc kết
  nối, hay lùi hạn ra xa hơn (kể cả hồi sinh token đã hết hạn), sẽ hỏi xác nhận.
* **Thu hồi và xóa.** Thu hồi có hiệu lực ngay: phiên đang mở bị đóng, mọi lời gọi sau đó, kể cả lời gọi đã duyệt nhưng
  chưa chạy, bị từ chối, và [những gì client đang chạy](../guides/permissions-and-operations.md#khi-client-hủy-mất-kết-nối-hoặc-mất-quyền-truy-cập)
  bị dừng. Token hết hạn cũng vậy. Không hoàn tác và không sửa được nữa. Chỉ xóa được bản ghi đã hết hạn hoặc đã thu hồi; lịch sử
  audit và lời gọi vẫn còn.
* Mỗi request được đối chiếu với bản ghi (bí mật đúng, chưa thu hồi hay hết hạn, kết nối được phép, Bearer đang bật).
  Không có credential trả `401` kèm `WWW-Authenticate: Bearer`; token sai, hết hạn, bị thu hồi hoặc không được phép trả
  `401 invalid_token` và không bao giờ thử lại bằng loại khác; header `Authorization` sai dạng hoặc lặp trả `400`; token
  đúng nhưng không còn quyền dùng được trả `403 insufficient_scope`. Khi tắt **Require authentication**, request có gửi
  token vẫn bị kiểm tra; request không có header được coi là caller cục bộ ẩn danh.
* Nếu file token bị hỏng, mọi token được quản lý và system token đều bị từ chối cho đến khi bạn bấm **Reset token store**:
  file cũ được để riêng, danh sách bắt đầu trống, và system token vẫn bị từ chối cho đến khi bạn chấp nhận lại.

### Chuyển khỏi system token

Nâng cấp vẫn chấp nhận system token nên không client nào bị khóa ngoài. Để bỏ hẳn:

1. Tạo một token cho mỗi client đang kết nối bằng system token.
2. Đặt token mới vào header `Authorization` của client đó.
3. Kiểm tra token mới đã có thời điểm dùng gần nhất và system token không còn được dùng.
4. Ở tab Bearer tokens, chọn **Disable system token** và xác nhận. Nếu không có token nào đang hoạt động cho phép kết nối
   cục bộ, bạn được cảnh báo là client cục bộ sẽ bị khóa ngoài.

Khi đã tắt, request dùng system token nhận 401 và phiên của nó bị đóng, `mcp-endpoint.json` chỉ còn URL (không có
`token`), và Quick Tunnel khởi động ở chế độ bearer không có token riêng: dùng token được quản lý cho phép kết nối Quick Tunnel.
**Accept the system token again** khôi phục lại bất cứ lúc nào.

### Quay lại 0.4.0

CodeMCP 0.4.0 không có Bearer token được quản lý: các token bạn đã tạo không dùng được, và bản đó lại nhận system token
của riêng nó, kể cả khi bạn đã tắt. Nó cũng không dùng được hai file mà 0.5.0 đã nâng cấp: Telegram không hoạt động vì
database có phiên bản mới hơn, và model endpoint do 0.5.0 lưu không được nạp. Hãy sao lưu `telegram.db` và
`managed/endpoints.json` trong thư mục state của CodeMCP trước khi cập nhật.

## Phiên bản giao thức

| Thế hệ | Version | Vòng đời |
| --- | --- | --- |
| Hiện đại | `2026-07-28` | Stateless, `server/discover`; header `MCP-Protocol-Version`, `Mcp-Method` và `Mcp-Name` phải khớp body |
| Legacy | `2024-11-05` … `2025-11-25` | `initialize` → `notifications/initialized` → `Mcp-Session-Id` gắn với caller |

Version không hỗ trợ trả `-32022`, header/body lệch trả `-32020`. Resource subscriptions không được quảng bá và trả method-not-found. `completion/complete` chỉ có cho id của các help guide ([resources](../reference/resources.md#completion-và-subscription)). `prompts/list`, `prompts/get` và help `codemcp://help/...` có trong cả hai thế hệ ([Prompts và help](../reference/prompts.md)). MCP Tasks extension `io.modelcontextprotocol/tasks` không phải capability của server: client hiện đại khai báo extension thì `subagent_start` trả task handle, với task id chính là run id của [subagent](../guides/subagent.md). Không tool nào khác tạo task; gọi Tasks mà không khai báo nhận `-32021`.

## Bảo mật listener local

- Chỉ bind loopback; `Host` phải là tên loopback khớp port của listener, còn `Origin` (nếu client gửi) phải là tên loopback với port bất kỳ, tránh DNS rebinding (`403`).
- Bắt buộc `Authorization: Bearer <token>` trừ khi tắt **Require authentication** (`401` với `WWW-Authenticate`): [token được quản lý](#bearer-token) hoặc system token của lần chạy gateway này khi bạn còn chấp nhận nó.
- `Content-Type: application/json`; request body tối đa **1 MiB**; HTTP `GET` trả `405`.
- Có một ingress tùy chọn **riêng biệt** cho OAuth 2.1 trên loopback origin khác: principal theo grant, category scopes, `401`/`403` challenge kèm `resource_metadata`, không CORS. Nó **không dùng chung** token Local HTTP. Cloudflare tunnel xử lý request trực tiếp trong RAM và có cơ chế xác thực riêng ([Cloudflare](cloudflare.md), [OAuth](oauth.md)).

## Công cụ và tài nguyên

| Tên | Nhóm | Mục đích |
| --- | --- | --- |
| `workspace_info` | read | Workspace root, Trust, thông tin editor/remote và lease generation |
| `read_file` | read | Đọc file trong root; ưu tiên buffer chưa lưu (`source: editorBuffer`) |
| `codemcp://workspace/info` | resource | Cùng dữ liệu như `workspace_info` |
| `codemcp://...` | resource | Tài nguyên read-only cho workspace, Git, process, changes, artifact, help ([Resources](../reference/resources.md)) |

`read_file` nhận `path` (tương đối, dấu `/`), `root` (index multi-root, mặc định 0), `offset` **hoặc** `startLine`/`endLine`, `maxBytes` (mặc định 256 KiB, trả về tối đa 512 KiB) và `outline`. Result chứa `revision` (`sha256:` của nội dung, không gồm BOM) và `lineCount`; nếu bị cắt có `nextOffset` hoặc `nextStartLine`. Đọc theo dòng trả toàn bộ dòng trong budget; `outline` trả symbol tree từ language server hoặc `outlineSource: unavailable`.

Từ chối path tuyệt đối, URI, `..`, dấu `\`, separator đã percent-encode, control character và Windows device name. Với root `file:`, canonical target phải nằm trong canonical root; symlink/junction không thể vượt root (`containment: canonical`). Virtual FS chỉ kiểm tra lexical.

## Ràng buộc workspace

Mỗi cuộc gọi gắn với window, workspace identity và generation tại admission. Không có active workspace → `NotActive`; workspace thay đổi khi đang chạy → `WorkspaceChanged`, **không tự chuyển hướng**. Tool failure là result `isError` với `structuredContent.error`; lỗi schema là JSON-RPC `-32602`.