# MCP endpoint — Local HTTP

**Ngôn ngữ:** [English](../../connections/local-http.md) · **Tiếng Việt**.

Endpoint HTTP tùy chọn phục vụ MCP tại `http://127.0.0.1:<port>/mcp` bằng **Streamable HTTP, chỉ POST**. Nó **mặc định tắt**: không có listening socket, bearer token hoặc `mcp-endpoint.json`. Bật bằng setting machine-scoped `codemcp.localHttp.enabled` (hoặc **CodeMCP: Turn On Local MCP HTTP**). Extension đồng bộ setting với gateway khi kết nối hoặc khi setting thay đổi, nên nhiều cửa sổ cùng nhận một trạng thái.

Port ngẫu nhiên trừ khi đặt `CODEMCP_MCP_PORT`. Khi bật, gateway bind loopback, tạo bearer token ngẫu nhiên mới, rồi ghi nguyên tử thông tin kết nối vào `mcp-endpoint.json` trong thư mục state (chỉ owner trên Unix, thư mục riêng theo user trên Windows). Khi tắt: xóa file, đóng listener, những request còn tồn tại nhận `503`, thu hồi token và các phiên được token đó xác thực. **Bật lại luôn tạo token mới.** Nếu bind port hoặc ghi file thất bại, không để lại listener hoạt động và status nêu lý do.

Tắt/bật Local HTTP không ảnh hưởng IPC của gateway, OpenAI tunnel, Cloudflare tunnel hoặc OAuth origin. File `mcp-endpoint.json` còn sót sau crash được dọn ở lần khởi động. Dành cho test/CI, `CODEMCP_LOCAL_HTTP=1` có thể thiết lập trạng thái ban đầu; IPC gồm `localhttp.configure {enabled}` và `localhttp.status`; `gateway.info` chứa `localHttp`, `bindAddress` (null nếu tắt) và `transports`.

## Phiên bản giao thức

| Thế hệ | Version | Vòng đời |
| --- | --- | --- |
| Hiện đại | `2026-07-28` | Stateless, `server/discover`; header `MCP-Protocol-Version`, `Mcp-Method` và `Mcp-Name` phải khớp body |
| Legacy | `2024-11-05` … `2025-11-25` | `initialize` → `notifications/initialized` → `Mcp-Session-Id` gắn với caller |

Version không hỗ trợ trả `-32022`, header/body lệch trả `-32020`. Resource subscriptions và completion không được quảng bá và trả method-not-found. `prompts/list`, `prompts/get` và help `codemcp://help/...` có trong cả hai thế hệ ([Prompts và help](../reference/prompts.md)). MCP Tasks extension `io.modelcontextprotocol/tasks` không phải capability của server: client hiện đại phải khai báo extension để `agent_spawn` và `agent_send` trả task handle; gọi Tasks mà không khai báo nhận `-32021` ([Chat tasks](../guides/chat-tasks-and-managed-agents.md)).

## Bảo mật listener local

- Chỉ bind loopback; `Host` và `Origin` phải là tên loopback khớp port, tránh DNS rebinding (`403`).
- Bắt buộc `Authorization: Bearer <token>` (`401` với `WWW-Authenticate`), token thay đổi theo lần chạy gateway.
- `Content-Type: application/json`; request body tối đa **1 MiB**; HTTP `GET` trả `405`.
- Có một ingress tùy chọn **riêng biệt** cho OAuth 2.1 trên loopback origin khác: principal theo grant, category scopes, `401`/`403` challenge kèm `resource_metadata`, không CORS. Nó **không dùng chung** token Local HTTP. Cloudflare tunnel xử lý request trực tiếp trong RAM và có cơ chế xác thực riêng ([Cloudflare](cloudflare.md), [OAuth](oauth.md)).

## Công cụ và tài nguyên

| Tên | Nhóm | Mục đích |
| --- | --- | --- |
| `workspace_info` | read | Workspace root, Trust, thông tin editor/remote và lease generation |
| `read_file` | read | Đọc file trong root; ưu tiên buffer chưa lưu (`source: editorBuffer`) |
| `codemcp://workspace/info` | resource | Cùng dữ liệu như `workspace_info` |
| `codemcp://...` | resource | Tài nguyên read-only cho workspace, Git, agent, process, changes, artifact, help ([Resources](../reference/resources.md)) |

`read_file` nhận `path` (tương đối, dấu `/`), `root` (index multi-root, mặc định 0), `offset` **hoặc** `startLine`/`endLine`, `maxBytes` (mặc định 256 KiB, tối đa 1 MiB) và `outline`. Result chứa `revision` (`sha256:` của nội dung thực đọc) và `lineCount`; nếu bị cắt có `nextOffset` hoặc `nextStartLine`. Đọc theo dòng trả toàn bộ dòng trong budget; `outline` trả symbol tree từ language server hoặc `outlineSource: unavailable`.

Từ chối path tuyệt đối, URI, `..`, dấu `\`, separator đã percent-encode, control character và Windows device name. Với root `file:`, canonical target phải nằm trong canonical root; symlink/junction không thể vượt root (`containment: canonical`). Virtual FS chỉ kiểm tra lexical.

## Ràng buộc workspace

Mỗi cuộc gọi gắn với window, workspace identity và generation tại admission. Không có active workspace → `NotActive`; workspace thay đổi khi đang chạy → `WorkspaceChanged`, **không tự chuyển hướng**. Tool failure là result `isError` với `structuredContent.error`; lỗi schema là JSON-RPC `-32602`.