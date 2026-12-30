# Cloudflare Tunnels

**Ngôn ngữ:** [English](../../connections/cloudflare.md) · **Tiếng Việt**.

CodeMCP có thể công khai gateway bằng **Named Tunnel** (nên dùng lâu dài) hoặc **Quick Tunnel** (chỉ dùng thử). Cả hai đều sử dụng connector nhúng trong Rust gateway (`crates/cf-tunnel`): **không cài `cloudflared`, không cần process phụ, không cần mở origin port hoặc listening socket**. Request từ Cloudflare Edge đi qua kết nối QUIC outbound và được xử lý **trong bộ nhớ** theo luồng xác thực → MCP dispatcher → active workspace. Không ingress nào được đặc quyền bypass chính sách.

## Chứng thực cho thành phần nào?

| Credential | Chứng thực | **Không** chứng thực |
| --- | --- | --- |
| Named connector token (SecretStorage → RAM gateway) | Connector CodeMCP với Cloudflare | MCP caller |
| Cloudflare Access assertion (`Cf-Access-Jwt-Assertion`) | Caller trên Named route `access` | OAuth route, Quick, connector |
| OAuth access token | Caller trên Named route `oauth` | Access route, Quick |
| Quick bearer (ngẫu nhiên mỗi lần chạy) | Caller trên Quick route, các tool mà quyền của token cho phép | Mọi route khác |

Gateway chọn cơ chế theo bảng ánh xạ hostname được xây từ settings. Request không thể tự chọn auth scheme khác. `Host` lạ bị từ chối `403` **trước** khi đến router.

## Named Tunnel

1. Trong [Cloudflare Dashboard](https://dash.cloudflare.com/), tạo **remotely managed tunnel** và lấy **connector run token**. Tạo **public hostname route** trỏ đến hostname bạn dùng. Service có thể là URL HTTP giả hợp lệ, ví dụ `http://localhost:80` — connector nhúng **không gọi URL đó**. Những route sử dụng service ngoài HTTP(S)/WebSocket hoặc `http_status:N` (TCP, SSH, RDP, Unix socket, bastion, private network) khiến **toàn bộ cấu hình không sử dụng được**; cấu hình hợp lệ cũ vẫn được giữ.
2. Điền settings `codemcp.cloudflare.named.*`: `hostname`, `authMode`, và nếu chọn Access thì `teamDomain` (`<team>.cloudflareaccess.com`), `audience` (AUD tag), `allowedCallers` (email hoặc service-token client ID), `scopes` (mặc định `["read"]`), tùy chọn `allowedOrigins`. Lưu token qua **CodeMCP: Cloudflare: Set Named Tunnel Token** rồi bật `codemcp.cloudflare.named.enabled`.
3. Với `authMode: access` (mặc định), gateway kiểm tra **mọi** request:
   - `Host` phải đúng hostname cấu hình; `Origin` trình duyệt phải trùng hostname hoặc nằm trong allow-list.
   - `Cf-Access-Jwt-Assertion` phải có chữ ký RS256 hợp lệ từ public keys của team (theo dõi key rotation, refetch có giới hạn; key stale thì fail closed); issuer khớp tuyệt đối `https://<team>.cloudflareaccess.com`; AUD và `exp`/`nbf` hợp lệ với sai số 60 giây.
   - Email/service-token ID đã xác minh phải có trong `allowedCallers`. **Danh sách trống chặn tất cả**: chỉ có Access không đồng nghĩa đã được cho phép. `scopes` quyết định nhóm tool được liệt kê/gọi.
   - Lỗi trả `401` (thiếu/sai assertion), `403` (caller hợp lệ nhưng không được phép, sai Host/Origin), hoặc `503` (không tải được key), trước khi tới workspace. Route này chỉ có **POST /mcp**.
4. Với `authMode: oauth`, route cũng nhận [Bearer token được quản lý](local-http.md#bearer-token) đã được cấp **Cloudflare Named Tunnel** khi công tắc Bearer đang bật. Gateway công khai [OAuth origin](oauth.md) tại `hostname`. Nếu OAuth đã bật và bạn không đặt URL thủ công, OAuth tự lấy hostname Named; nếu đã đặt public URL riêng, hostname phải khớp host của URL đó. Toàn bộ discovery, client registration, authorization, consent trong editor, token, revocation và `/mcp` do OAuth handlers hiện có phục vụ trong RAM. **Không đặt Cloudflare Access application trước hostname này:** OAuth client không thể cung cấp Access JWT. Nếu OAuth tắt hoặc đổi host, phần OAuth của route ngừng ngay dù tunnel vẫn chạy (Bearer token đã được cấp vẫn dùng được). Loopback listener của OAuth (nếu tồn tại) tách biệt và **không phải origin cho Named Tunnel**.
5. Trạng thái từ `tunnel.cloudflare.status` / **Control Center → Connections → Cloudflare Named** gồm:
   - `connecting`: đang kết nối;
   - `waiting_for_remote_config`: đã đăng ký Edge, nhưng chưa nhận route hợp lệ từ Dashboard; request trả `503`;
   - `ready`: đăng ký và nhận route thành công;
   - `retrying`: đang thử lại;
   - `auth_failed`: Edge từ chối token (sai hoặc đã thu hồi);
   - `failed`: đã dừng thử;
   - `stopped`: đã tắt.

Chỉ coi hostname sẵn sàng khi `ready`. Khi đổi config, gateway chạy connector thay thế trước và chỉ loại connector cũ sau đó; Edge cân bằng tải giữa các connector cùng tunnel. Nếu Edge từ chối cấu hình mới, connector cũ vẫn phục vụ và báo lỗi. Sửa bất kỳ trường nào, kể cả một allowed caller, đều cấu hình lại tunnel đang chạy. Sau khi gateway khởi động lại hoặc crash, mỗi cửa sổ gửi lại settings; tunnel đang chạy đúng cấu hình đó được giữ nguyên.

### Cấu hình bằng giao diện editor

Vào **Control Center → Connections → Cloudflare Named**. Hostname, auth mode và các trường Access nằm trong **một tab trình sửa biểu mẫu** mở bằng **Sửa** ([Editor UI](../guides/editor-ui.md#tab-trình-sửa-biểu-mẫu)); không cần chuỗi native prompt. Token connector có thao tác riêng **Set token** / **Update** / **Delete** trong hộp thoại che nội dung, được lưu trong SecretStorage và không hiện lại. Token thay thế bị Cloudflare từ chối hoặc không kết nối được sẽ không được giữ (token cũ được khôi phục), và **Delete** hỏi trước.

Mode mặc định là **Access**; form không tự chuyển hostname sang OAuth. Bật tunnel bị chặn nếu thiếu token hoặc hostname; Access mode còn yêu cầu team domain, AUD, ít nhất một allowed caller và một nhóm tool. Trước khi bật sẽ có xác nhận.

Các trạng thái hiển thị đúng thực tế: **Configured**, **Connecting**, **Waiting for remote configuration**, **Ready**, **Auth failed**, **Unavailable**. **Ready** chỉ xác nhận đăng ký connector và nhận route, **không chứng minh** request đã đi được từ Internet đến host. Nếu hostname gateway đang phục vụ khác với setting, UI cảnh báo.

Trang luôn có **Service URL for the Cloudflare Dashboard route** kèm Copy: dùng OAuth loopback origin khi gateway có, ngược lại là `http://127.0.0.1:53138`. Đây **chỉ là gợi ý tương thích cho Dashboard**. Connector trả lời trong bộ nhớ, không mở port hoặc gọi địa chỉ này. Setting `named.originPort` đã lỗi thời, bị bỏ qua và không xuất hiện trong form.

Hướng dẫn thực hành từng trường: [Kết nối ChatGPT — Cloudflare Named + OAuth](chatgpt-setup.md#2-cách-b--cloudflare-named-tunnel--oauth).

## Quick Tunnel — địa chỉ tạm thời

**CodeMCP: Cloudflare: Start Quick Tunnel…** hiển thị Quick Pick giải thích rủi ro công khai, rồi yêu cầu URL `*.trycloudflare.com` từ Quick Tunnel API (một POST, giới hạn kích thước kết quả, không follow redirect, hostname phải có đúng một nhãn trước `trycloudflare.com`).

Quick Tunnel này **không tự chạy** và khác với Quick Tunnel dành riêng cho OAuth khi chưa có Named Tunnel ([OAuth](oauth.md)). Người có URL có thể kết nối tới Cloudflare route, nên gateway còn yêu cầu bearer token: [token được quản lý](local-http.md#bearer-token) cho phép kết nối từ xa, hoặc **token ngẫu nhiên mỗi lần chạy**, chỉ hiển thị một lần kèm nút Copy, và có mọi quyền (chế độ quyền của workspace vẫn áp dụng). Nó chỉ phục vụ đúng hostname API cấp, không dùng chung danh tính Named và không phục vụ OAuth.

Quick Tunnel đang bật được khởi động lại sau khi gateway restart, với địa chỉ và token mới chỉ hiển thị một lần. Địa chỉ Quick Tunnel đổi mỗi lần khởi động và không cam kết uptime: cần địa chỉ cố định hoặc dịch vụ chạy lâu thì dùng Named Tunnel. Phiên OAuth Quick là phiên riêng, có dòng riêng và được quản lý ở Authentication.

Giới hạn: không cam kết uptime, không hỗ trợ SSE, hostname thay đổi mỗi lần Start. Stop hoặc gateway exit sẽ đóng connector và hủy đăng ký.

## Ghi chú giao thức Edge

- **Discovery:** DNS-over-HTTPS (`1.1.1.1`) truy vấn SRV `_v2-origintunneld._tcp.argotunnel.com`; fallback `region1.v2.argotunnel.com` / `region2.v2.argotunnel.com` trên UDP 7844.
- **Transport:** QUIC, TLS 1.3, ALPN `argotunnel`, SNI `quic.cftunnel.com`; chỉ tin root CA Cloudflare từ `crates/cf-tunnel/cloudflare-edge-roots.pem`, không dùng system trust store. **Chỉ QUIC**: nếu UDP bị chặn, tunnel đứng ở `retrying` với lỗi handshake timeout; không fallback HTTP/2.
- **Control:** stream đầu mang Cap'n Proto RPC `RegistrationServer.registerConnection` (schema `crates/cf-tunnel/schema/tunnelrpc.capnp`). Connector tự nhận diện `codemcp-cf-tunnel.v<version>` với feature `allow_remote_config`, `serialized_headers` và `support_quic_eof`. Edge đẩy cấu hình bằng `ConfigurationManager.updateConfiguration` trên RPC stream, hoặc gửi HTTP request trên data stream (`ConnectRequest` với `HttpMethod`/`HttpHost`/`HttpHeader:*`, body) và nhận `ConnectResponse` (`HttpStatus`/`HttpHeader:*`, body). UDP/ICMP sessions bị từ chối.
- **Giới hạn:** request body 1 MiB, header 128 KiB, response 16 MiB, tối đa 256 request đồng thời mỗi connection, timeout 300 giây, cấu hình remote 1 MiB/tối đa 256 rule.
- Mỗi tunnel dùng **một kết nối**. Retry exponential backoff + jitter 1–60 giây; Quick ngừng sau 8 lần lỗi liên tiếp; Named tiếp tục retry đến khi Stop hoặc bị từ chối vĩnh viễn. Khi Edge từ chối connector Named vĩnh viễn (`auth_failed`), gateway vẫn tự kết nối lại: mỗi lần thất bại chờ thêm 10 giây (tối đa 5 phút; tính lại sau 30 giây phục vụ ổn định) cho đến khi bạn Stop hoặc lưu cấu hình mới. Trạng thái có `restarts` và `nextRetryMs`.

## Settings không còn tác dụng

`codemcp.cloudflare.cloudflaredPath`, `codemcp.cloudflare.cloudflaredSha256` và `codemcp.cloudflare.named.originPort` **đã bị bỏ qua**. CodeMCP không tải/spawn `cloudflared` và không kết nối Service URL của Dashboard. Token Named đã lưu vẫn được dùng. Local HTTP mặc định tắt ([Local HTTP](local-http.md)).

## Phạm vi kiểm thử

Connector được kiểm thử end-to-end với **mock Edge có gắn nhãn** (`codemcp_cf_tunnel::mock_edge`): parse/redact token, validate ingress rules và atomic replacement, `503` trước cấu hình đầu tiên, request framing/path confusion, Quick provisioning, registration, remote config, phục vụ request, reconnect, request bị bỏ, từ chối vĩnh viễn, shutdown khi đang connecting, TLS với trust roots sai. Các flow Access/scope/Host/Origin/Quick/OAuth qua gateway dùng mock tại `crates/gateway/tests/ingress/{cloudflare,oauth_tunnel}.rs`; gateway thật không có TCP listener khi Local HTTP tắt (`crates/gateway/tests/runtime/process.rs`).

Test Quick Tunnel trực tiếp với Edge có thể bật thủ công:

```sh
CODEMCP_LIVE_QUICK_TUNNEL=1 cargo test -p codemcp-gateway --test ingress live_quick_tunnel_end_to_end -- --nocapture
```

Bài test này kiểm tra Edge discovery, QUIC/TLS, đăng ký, public `*.trycloudflare.com`, MCP `tools/call` qua HTTPS với bearer, `401` nếu thiếu bearer và dừng sạch. Quick Tunnel API có rate limit `429` khi chạy liên tục; hostname mới có thể cần thời gian DNS lan truyền.

**Chưa có automated test với Named Tunnel trên Cloudflare Edge thật**: cấu hình Edge đẩy, route Dashboard, Access headers và multi-hostname mới chỉ qua mock. Để kiểm thử, dùng tunnel riêng không phải production, cấu hình test hostname, test `POST /mcp` với/không có Access assertion hợp lệ. Không dùng production token. Chưa triển khai HTTP/2 fallback hoặc HA multi-connection.
