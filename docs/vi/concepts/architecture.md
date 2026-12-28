# Kiến trúc CodeMCP

**Ngôn ngữ:** [English](../../concepts/architecture.md) · **Tiếng Việt**.

CodeMCP gồm **một VS Code extension**, một **Rust gateway process** và **Rust native module**. Extension hoạt động trong extension host sở hữu workspace (local/WSL/SSH/Dev Container) và khởi chạy gateway tại đó.

```mermaid
flowchart TB
  Clients["MCP clients"] -->|"Local HTTP, Tunnel, OAuth"| GW
  subgraph Host["Extension host sở hữu project"]
    GW["Rust gateway<br/>MCP, policy, approval, trace, tunnels"]
    UI["Extension UI<br/>IPC client, approval, Control Center"]
    WS["Extension workspace<br/>tool catalogue, file access, editor API"]
    NM["Native module NAPI<br/>edit, AST, Git, memory"]
    GW <-->|"IPC named pipe / 0600 socket, token, window id"| UI
    UI -->|"typed envelope trong process"| WS
    WS --- NM
  end
```

## Các thành phần

| Thành phần | Trách nhiệm | Source |
| --- | --- | --- |
| Gateway | Xác thực caller, giao thức MCP, bind request với workspace lease, review, permission mode, approval, rate limit, audit; điều phối extension; quản lý tunnel, browser session và profile, model endpoint và lượt chạy [subagent](../guides/subagent.md) | `crates/gateway`, `crates/mcp`, `crates/coordinator` |
| Tunnel và OAuth | OpenAI Secure MCP Tunnel, Cloudflare connector nhúng, xác minh Access JWT, OAuth 2.1 authorization/resource server | `crates/openai-tunnel`, `crates/cf-tunnel`, `crates/cloudflare`, `crates/oauth` |
| UI side | IPC client của gateway, trang approval/consent, giám sát gateway, sidebar và Control Center | `extensions/codemcp/src/ui` |
| Workspace side | Thực thi tool call đã duyệt qua VS Code API/native module, kiểm tra generation | `extensions/codemcp/src/workspace` |
| Native module | Verified edit, anchor, AST search, Git commit plan, SQLite memory | `crates/native-workspace` và `edit`, `ast`, `diff`, `vcs`, `memory` |

## Luồng tool call

```mermaid
sequenceDiagram
  participant C as MCP client
  participant G as Gateway
  participant U as UI
  participant W as Workspace
  C->>G: tools/call (principal, scopes)
  G->>G: rate limit, lease, review, permission mode
  G->>U: ui.approve (nếu mode yêu cầu)
  U-->>G: allow once, allow session hoặc deny
  G->>U: host.exec (window, workspace, generation)
  U->>W: typed envelope
  W-->>U: result
  U-->>G: result
  G-->>C: result (ghi private trace)
```

Stale request trả `NotActive` hoặc `WorkspaceChanged`, **không chuyển sang workspace khác**. Write đã dispatch nhưng kết quả không rõ sẽ **block lease**, không tự chạy lại ([điều phối](coordination.md)).

## Policy và Operations

Gateway xử lý lần lượt: **rate limit → quiescing → bind current lease → review từng call → permission mode → approval (nếu ask) → dispatch → audit**. Review từ chối request không thể hiển thị đầy đủ. `policy.rs` quyết định deny/ask/auto theo category; `operations.rs` cung cấp read model của call/resource/browser đang chạy và đường dừng tác vụ. Không bước nào tự cấp quyền vượt khỏi authentication, scopes, Workspace Trust và ownership. TypeScript không quyết định policy, chỉ hiển thị prompt và thực thi call được duyệt. Xem [Operations](../guides/permissions-and-operations.md) và [Security](security.md).

## Envelope và giao thức

Một envelope JSON (`v`, `kind`, `id`, `windowInstanceId?`, `correlationId?`, `deadlineUnixMs?`, `cancellationId?`, `method?`, `payload`, `error?`) được dùng cho mọi hop nội bộ. Format NDJSON, `v=1`, tối đa **1 MiB/frame** (kiểm tra trước parse). ID theo regex `[A-Za-z0-9._:-]{1,128}`; method tối đa 64 ký tự; từ chối field lạ và key `__proto__`/`constructor`/`prototype`. Taxonomy lỗi: `NotActive`, `WorkspaceChanged`, `UntrustedWorkspace`, `ApprovalDenied`, `Cancelled`, `DeadlineExceeded`, `RemoteDisconnected`, `UnsupportedCapability`, `TransportUnavailable`, `ProtocolMismatch`, `PayloadTooLarge`, `InvalidRequest`, `UnknownMethod`, `Conflict`, `RateLimited`, `Internal`.

Rust `crates/protocol`, TypeScript `packages/protocol` và native module kiểm tra cùng fixtures `packages/protocol/fixtures/*.json`.

Gateway phục vụ MCP hai kỷ nguyên: modern `2026-07-28` (stateless, `server/discover`) và legacy `2024-11-05` tới `2025-11-25` (session gắn principal), cộng Tasks extension khi client khai báo ([Local HTTP](../connections/local-http.md)).

## Đảm bảo tại workspace runtime

- `hello` bind workspace host với window ID đã xác thực; hello mới nhất làm ID cũ không còn hợp lệ.
- Reply có activation nonce của callee; UI từ chối nonce từ instance khác.
- Request mang deadline tuyệt đối; host từ chối request quá hạn trước thực thi.
- Gateway, extension và native module phải **khớp chính xác version và protocol**. Cửa sổ gặp gateway khác phiên bản sẽ báo kết nối thất bại, nêu rõ một phiên bản khác đang chạy và tiếp tục kiểm tra cho đến khi gateway đó kết thúc; native module khác phiên bản không được nạp và được báo là không dùng được.
- Native module load từ bản sao theo content hash sau xác minh SHA-256; lỗi khi nạp được degrade thành `native module unavailable` với thông báo đã làm sạch, không làm dừng extension host.
- Native module chạy ngay trong extension host, và bản release dừng cả tiến trình khi Rust panic (`panic = "abort"`). Lỗi do module trả về là lỗi công cụ bình thường; còn một panic trong module sẽ kết thúc toàn bộ extension host: VS Code khởi động lại host, mọi extension của cửa sổ khởi động lại theo, và công việc đang chạy bị mất. Hiện chưa biết input nào gây ra panic.

UI và workspace là **hai phần của một extension**, không có extension command bridge mà extension khác giả mạo được. Các window trên cùng host chia sẻ gateway; host khác nhau (local/WSL/SSH khác máy) có gateway riêng.

## Vòng đời

Gateway chạy process với stdio pipe; stdin đóng thì gateway exit, không tồn tại độc lập khỏi extension host. Graceful stop đóng stdin rồi sau **2 giây** có thể kill. Stdio chỉ chứa control `ready`, `ping`, `status`. Gateway độc quyền state dir bằng OS file lock.

## Các quyết định thiết kế

- **Một gateway cho mỗi host, không phải daemon:** tunnel, xác thực và MCP listener chạy một lần mỗi máy, trong một process riêng thuộc về extension host đã khởi động nó. Gateway crash không ảnh hưởng tới extension host. Chiều ngược lại thì không đúng: khi extension host đó kết thúc hoặc crash, gateway và các tunnel dừng theo, nên không còn process mồ côi, và một cửa sổ khác đang mở sẽ khởi động gateway mới ([điều phối](coordination.md#phục-hồi)).
- **Một extension duy nhất:** `extensionKind ["workspace","ui"]`, host nằm tại workspace; không cần bridge qua VS Code command giữa hai extension.
- **Policy tập trung trong Rust:** authentication/approval/permission mode chỉ một nơi. TS adapter dùng VS Code public API: documents, `workspace.fs`, `WorkspaceEdit`, terminal, Git, debug, language providers.
- **IPC chỉ local:** Windows named pipe + DACL user, Unix socket 0600 trong dir 0700, token mỗi session và window ID đã xác thực; không mở TCP.
- **Fencing thay heartbeat:** OS file lock xác định owner; SQLite lease một dòng với generation đơn điệu, transaction immediate; không dùng wall-clock để xác định thứ tự. Kết quả không rõ block tới khi user reconcile.
- **MCP dispatcher tự quản:** `crates/mcp` dual-era phía sau trait `Backend`; principal/transport per-request, bind lease lúc admission. Phía server không dùng `rmcp`: crate này là client cho các server MCP upstream (`crates/upstream`) và, cùng với TypeScript MCP SDK chính thức, là client độc lập trong test.
- **Process do CodeMCP quản lý:** `run_command` spawn program và mirror output vào `Pseudoterminal`, không gửi text vào shell người dùng vì khó có exit code chính xác. Nhờ vậy có exit status thật, masked output giới hạn, env allow-list và terminate tree đã xác minh; đổi lại aliases/session environment mặc định không có.
- **Edit có revision guard:** Read trả SHA-256 revision (ưu tiên dirty buffer). Write mang revision/line anchor và kiểm tra lại sát thời điểm apply, báo kết quả từng file.
- **Git transaction:** staging trong alternate index, so digest user index trước/sau; commit chỉ chứa nội dung đã duyệt. Không push/amend/rebase/reset/switch branch.
- **Cloudflare connector nhúng:** QUIC trong gateway, không `cloudflared` và không origin port; connector token chỉ đăng ký connector, caller phải tự được xác thực.
- **Một engine trình duyệt:** Camoufox, do gateway điều khiển qua automation pipe; Asset Manager tải và xác minh từ Runtimes & Assets, không bundle trong extension. Không còn Integrated Browser, installed browser hay driver CDP.
- **Không OS sandbox; telemetry là opt-in:** policy, Workspace Trust và path containment không thay thế sandbox. Dữ liệu local, trace riêng tư và export do người dùng chủ động. Số liệu ẩn danh (chỉ mã) chỉ rời máy sau khi chủ sở hữu bật `codemcp.telemetry.enabled` ([telemetry và báo cáo hỗ trợ](../guides/telemetry-and-support-reports.md)).
- **Schema version:** protocol/tool/schema SQLite có ID riêng; store không mở được sẽ được báo hoặc quarantine, không lặng lẽ ghi đè ([Storage](../reference/storage.md)).
