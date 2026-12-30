# OAuth dành cho MCP client từ xa

**Ngôn ngữ:** [English](../../connections/oauth.md) · **Tiếng Việt**.

CodeMCP có thể công khai MCP endpoint qua **OAuth 2.1** để ChatGPT, Claude và các hosted client kết nối đến HTTPS hostname ổn định. Bạn duyệt từng client lần đầu ngay trong VS Code và có thể thu hồi kết nối bất cứ lúc nào. Đây là ingress riêng biệt: **không thay thế hoặc làm yếu** bearer token của Local HTTP, Cloudflare Access, Quick Tunnel hay OpenAI Tunnel. Credential của ingress này không được dùng để vượt qua ingress khác.

## Điều kiện cần

- Một **HTTPS origin công khai ổn định** bạn kiểm soát, ví dụ `https://mcp.example.com`. Đây là **OAuth issuer**; MCP endpoint là `https://mcp.example.com/mcp`.
- Gateway không tự terminate TLS. Cách đơn giản là **Cloudflare Named Tunnel** cấu hình `authMode: oauth` để xử lý OAuth trong RAM, **không có origin port**. Hoặc dùng reverse proxy/tunnel khác forwarding về loopback OAuth origin.
- Ít nhất một cửa sổ VS Code với workspace **đã Activate Here**. Trang consent hiển thị tại cửa sổ đó; grant gắn với workspace đang active lúc duyệt.

## Cấu hình

1. Bật OAuth từ **Control Center → Authentication** và thiết lập public origin nếu tự dùng hostname. Gateway kiểm tra phải là hostname DNS HTTPS: không IP, user/password, query, fragment; không path ngoài tùy chọn `/mcp`. Gateway chọn một loopback port cố định và duy trì qua restart, hiển thị `localOriginUrl = http://127.0.0.1:<port>`.
2. Kết nối hostname với gateway:
   - **Embedded Cloudflare Named Tunnel:** đặt `codemcp.cloudflare.named.authMode=oauth` và `hostname=mcp.example.com`, thêm public hostname route đúng hostname trên Dashboard. Service URL trong Dashboard **không được connector nhúng gọi tới**. Tunnel chuyển request trực tiếp tới OAuth handler trong RAM; `localOriginUrl` không được dùng. Không áp dụng Cloudflare Access cho hostname OAuth.
   - **Reverse proxy/tunnel tự vận hành:** forward hostname đến `localOriginUrl` và **giữ nguyên header `Host: mcp.example.com`**. Gateway so sánh `Host` với tên đã cấu hình; không tin `X-Forwarded-*`. Vì vậy sau proxy tự vận hành, mọi bên gọi đều trông giống proxy và **dùng chung một giới hạn tần suất**: một bên gọi gửi dồn dập cũng chặn đăng nhập mới của những bên khác, nên hãy giới hạn theo từng client tại proxy. Client đưa ra refresh token còn hợp lệ vẫn gia hạn được quyền truy cập.
3. Chọn **Run discovery check** (IPC `oauth.test`). Nó kiểm tra metadata công khai, issuer/resource, hỗ trợ PKCE `S256`, và `/mcp` không token trả `401` với challenge `resource_metadata`. **Không chứng minh client ChatGPT thực sự đăng nhập được.**
4. Chọn **Copy MCP URL** và đưa URL này vào MCP client. Client tự discovery authorization server.
5. Lần kết nối đầu mở trang browser **Waiting for approval in VS Code** và consent trong cửa sổ active. Trang cho biết tên client, cách nhận diện, địa chỉ redirect và các scope được yêu cầu. Cả hai trang hiện cùng một mã ngắn: hãy so sánh, và từ chối yêu cầu có mã khác với mã trong trình duyệt của bạn hoặc yêu cầu bạn không bắt đầu. Khi Approve, grant xuất hiện tại **Authentication → Authorized clients**.
6. Có thể **Revoke** một grant hoặc **Revoke all** ngay lập tức; request tiếp theo sẽ bị từ chối và [những gì client đang chạy](../guides/permissions-and-operations.md#khi-client-hủy-mất-kết-nối-hoặc-mất-quyền-truy-cập) bị dừng.

## Scopes

Các nhóm tool có thể cấp là `read`, `write`, `execute`, `network`, `control`. Mặc định cung cấp cả năm (`oauth.configure` nhận danh sách `scopes` hẹp hơn); quyền client yêu cầu chỉ là lựa chọn sẵn, và trên trang phê duyệt bạn có thể cấp ít hơn hoặc nhiều hơn yêu cầu, tối đa bằng những gì đang cung cấp. **`control` bao gồm mọi quyền còn lại**: chọn Control là cấp mọi quyền đang cung cấp. Access token chỉ liệt kê/gọi các tool thuộc nhóm được cấp. Vượt scope trả `403 insufficient_scope` trước khi tới workspace.

Scope OAuth **không nâng permission mode**. Workspace Trust, permission mode, review, approval từng tool và audit vẫn áp dụng. Mỗi grant tạo principal riêng `oauth:<id>`.

## Cách hoạt động

- Client có thể tự định danh bằng **Client ID Metadata Document (CIMD)** hoặc **Dynamic Client Registration**. Consent phân biệt chúng: tài liệu metadata chỉ xác thực được host chứa tài liệu; tên tự khai và redirect URI của dynamic registration **chưa được xác minh**.
- Đăng ký client khá linh hoạt: client xin client secret, grant type khác hoặc scope lạ vẫn được chấp nhận và nhận lại đúng những gì CodeMCP hỗ trợ (public client dùng PKCE, không secret).
- Connector không tự đăng ký được và đòi OAuth client ID + secret (ví dụ connector MCP tuỳ chỉnh của Gemini) dùng **client do chủ máy tạo**: ở trang OAuth chọn *Create client* (mở một [tab trình sửa biểu mẫu](../guides/editor-ui.md#tab-trình-sửa-biểu-mẫu); phải xác nhận trước khi tạo), nhập redirect URI mà connector hiển thị, rồi dán client ID và secret vào connector. Secret chỉ hiện một lần, chỉ lưu hash. Client này xác thực bằng `client_secret_basic` hoặc `client_secret_post` ở mọi yêu cầu token và hiện là *Known client* trong trang approve. Xoá client sẽ thu hồi các grant của nó.
- Access token tồn tại **1 giờ**; refresh token được xoay vòng. Dùng lại refresh token cũ hoặc authorization code đã dùng sẽ **thu hồi toàn bộ grant**.
- Grant thuộc workspace được duyệt. Nếu chuyển workspace, request nhận `WorkspaceChanged` ("kết nối được duyệt cho workspace khác; hãy duyệt việc chuyển nó sang workspace này trong VS Code rồi thử lại") và cửa sổ đang giữ workspace mở một trang hỏi grant có được đi theo bạn không. **Approve** chuyển grant sang workspace này: quyền, token và hạn dùng không đổi, client chỉ cần thử lại. **Deny**, đóng trang, Escape, hết hạn hoặc workspace đổi giữa chừng thì grant ở nguyên chỗ cũ và một phút sau mới hỏi lại. Quay về workspace cũ mà chưa chuyển thì grant lại dùng được ở đó.
- Nếu không có window active/không thể liên lạc, consent bị từ chối ngay. Timeout, câu trả lời sai request hoặc workspace đổi lúc đang hỏi đều dẫn tới từ chối.
- Grants, clients và revocation được lưu trong `<state-dir>/oauth/oauth.db`, chỉ lưu hash, **không lưu token gốc**; tồn tại qua restart. Pending consent và authorization code thì không. Database hỏng được chuyển thành `oauth.db.corrupt-<time>`, tạo mới và status `storage_reset` (mất các grant cũ).
- Thu hồi mà không ghi được vào database (chẳng hạn đầy đĩa) được báo là lỗi (`storage`). Việc thu hồi vẫn có hiệu lực ngay và gateway tiếp tục thử lưu; khi chưa lưu được, khởi động lại sẽ làm mất việc thu hồi đó.
- Thay public origin cũng thay **issuer**, làm tất cả grant cũ không hợp lệ. Khi còn client được ủy quyền, phải xác nhận bằng `confirmIssuerChange` trước khi chuyển, rồi grant bị thu hồi. Không còn grant nào hoạt động thì không hỏi.

## Hợp đồng IPC (dành cho UI và test)

| Method | Payload | Kết quả |
| --- | --- | --- |
| `oauth.status` | `{}` | `{enabled, state, issuer, mcpUrl, publicHost, localOriginUrl, port, devLoopback, scopesOffered, pendingConsents, grants, issuerChanged, error?, lastSelfTest?}` |
| `oauth.configure` | `{enabled, publicUrl?, port?, devLoopback?, scopes?, confirmIssuerChange?}` | Status |
| `oauth.test` | `{}` | `{ok, checks:[{id,ok,detail}]}` |
| `oauth.grants` | `{offset?,limit?}` | Danh sách grant được phân trang, kèm tổng số |
| `oauth.revoke` | `{grantId}` | `{revoked}` |
| `oauth.revokeAll` | `{}` | `{revoked}` |
| `oauth.deleteRevoked` | `{grantId}` | `{deleted}`; chỉ xóa grant đã thu hồi và các hash token |
| `oauth.clients` | `{}` | `{clients: [{clientId, name, redirectUris, createdMs}]}` (không bao giờ có secret) |
| `oauth.clientCreate` | `{name, redirectUris}` | `{client, clientSecret}`; secret chỉ có trong phản hồi này |
| `oauth.clientDelete` | `{clientId}` | `{deleted, revoked}` |
| `ingress.setLocalAuth` | `{mode:"bearer"\|"none",acknowledge?}` | `{mode}` |
| `auth.status` | `{}` | `{revision, requireAuth, methods:{oauth,bearer}, routes, offBlockers, storageError}` |
| `auth.preview` | `{requireAuth,oauth,bearer}` | `{revision, after, reduces, sessions, blockers, warnings}` (không đổi gì) |
| `auth.apply` | `{requireAuth,oauth,bearer,revision,acknowledge?,confirmIssuerChange?}` | trạng thái mới; nguyên tử, tắt xác thực cần `acknowledge`, cần `confirmIssuerChange` khi preview cảnh báo `issuer_changes` |

`oauth.status.state` gồm `not_configured` (cả khi disabled), `starting`, `ready`, `unreachable` (self-test thất bại, hoặc tunnel mang OAuth đã kết thúc), `awaiting_approval`, `error`. `error.code` là `named_unavailable` hoặc `address_changed`: xem [bên dưới](#oauth-được-công-khai-ở-đâu). `grants` có `active`/`total`. `oauth.grants` trả `id`, `clientId`, `clientDisplay`, `identity`, `scopes`, thời điểm tạo/lần sử dụng/hết hạn, `status`, `workspace`.

Cửa sổ trả lời `ui.oauth.consent` bằng `{consentId, decisionToken, approve, scopes}`. Token quyết định chỉ được gửi tới cửa sổ active và không xuất hiện trong status.

## Chế độ không xác thực (chỉ local)

`ingress.setLocalAuth {mode:"none", acknowledge:true}` cho phép **loopback `/mcp`** nhận request không có bearer, principal `local-none`. Host/Origin guards, Workspace Trust, permission mode, approval và audit vẫn hoạt động nhưng **mọi chương trình trên máy có thể gọi tools**, vì vậy chỉ dùng để thử nghiệm. Gateway từ chối mode này nếu đã cấu hình OAuth, Cloudflare hay OpenAI Tunnel và không cho khởi động các tunnel khi mode này bật. Không lưu qua restart (sẽ yêu cầu xác thực trở lại). OAuth origin **luôn yêu cầu access token** và không bao giờ cho phép local no-auth.

## Phương thức xác thực

**Require authentication** và hai phương thức bên dưới độc lập với nhau:

- **OAuth**: client đăng nhập và bạn duyệt trong VS Code.
- **Bearer token**: system token và [token của bạn](local-http.md#bearer-token), mỗi token chỉ trên các kết nối đã chọn.

Có thể bật cả hai; mỗi tuyến dùng những gì nó hỗ trợ. Endpoint cục bộ và Quick Tunnel chỉ nhận Bearer, OAuth origin chỉ
nhận OAuth, Named Tunnel ở chế độ OAuth nhận cả hai (token cần kết nối **Cloudflare Named Tunnel**). Named Tunnel ở chế
độ Access chỉ do Cloudflare Access kiểm tra; OpenAI tunnel không bị ảnh hưởng. Credential của request quyết định phương
thức nào xét nó: credential bị từ chối không bao giờ được thử lại theo loại kia.

Ở tab **Sign-in**, đổi các công tắc rồi chọn **Save changes**. CodeMCP cho biết sẽ thay đổi gì, gồm cả các phiên đang
kết nối sẽ bị ngắt, và hỏi trước khi áp dụng; nếu có phần nào thất bại thì không gì thay đổi. Khi còn yêu cầu xác thực
phải bật ít nhất một phương thức. Chỉ tắt được **Require authentication** cho endpoint cục bộ (loopback), khi OAuth tắt
và không cấu hình tunnel nào, và nó bật lại khi gateway khởi động lại. Bật OAuth có thể khởi động Quick Tunnel để công
khai nó. Nếu OAuth sẽ chạy ở địa chỉ khác với địa chỉ mà các client đã được duyệt, câu hỏi cũng cho biết bao nhiêu client sẽ
ngừng hoạt động.

## OAuth được công khai ở đâu?

Khi không điền public URL thủ công, gateway tự chọn:

1. **Named Tunnel** có `authMode: oauth`: OAuth dùng hostname của Named. Khi hostname giữ nguyên, grant có thể tiếp tục hợp lệ.
2. **Nếu không có Named phù hợp:** CodeMCP khởi động Quick Tunnel **riêng cho OAuth**, dừng khi tắt OAuth. Đây là môi trường phát triển: mỗi lần khởi động hostname khác, issuer khác, grant cũ bị thay và client phải cấu hình lại. Giống Named Tunnel ở chế độ OAuth, địa chỉ này cũng nhận managed token được cấp kết nối Quick Tunnel. Nó **khác** Quick Tunnel bearer khởi động bằng lệnh **Start Quick Tunnel…**. Khi tunnel này kết thúc hẳn (máy ngủ, mất mạng vài phút), trạng thái là **Unreachable** và gateway tự mở tunnel mới; thông báo **The public URL changed** hiện cho đến khi có client được duyệt ở địa chỉ mới.

CodeMCP không bao giờ tự rời một địa chỉ lâu dài khi còn client được ủy quyền cho địa chỉ đó. Khi Named Tunnel bị dừng, bị Cloudflare từ chối hoặc chưa kết nối xong, OAuth chờ nó (`named_unavailable`) và các grant được giữ nguyên; khi tunnel có hostname khác, OAuth chờ bạn (`address_changed`). **Use another address…** trên trang chuyển OAuth sau khi bạn xác nhận rằng mọi client phải kết nối lại.

Nếu Named OAuth khả dụng, **Authentication → Connection settings** (hoặc **CodeMCP: Switch OAuth Address (Named / Quick Tunnel)…**) có nút **Switch to the Quick Tunnel** / **Switch to the Named Tunnel**. Đổi address phải xác nhận vì client đã được duyệt sẽ phải reconnect. Lựa chọn được lưu dưới `ingress=auto\|named\|quick`; `oauth.status` trả `ingress`, `prefer` và `available`. Chuyển sang Named sẽ đóng Quick.

`oauth.configure` thực hiện **all-or-nothing**: origin mới khởi động và cấu hình mới được lưu thành công trước khi thay origin cũ và thu hồi grant issuer cũ. Khi không khởi động được (port bận, tunnel lỗi) hoặc lưu thất bại, origin cũ được giữ/khôi phục, grant không bị thu hồi, status báo trạng thái thực (`rollback_failed` nếu không khôi phục được). Consent gắn với window/workspace/activation generation khi được hỏi; nếu context đổi, kể cả đóng/mở lại đúng workspace, consent cũ bị từ chối.

Named Tunnel ở `access` **không thể** vận chuyển OAuth. Khi đó OAuth dùng Quick Tunnel và tự chuyển sang Named khi Named được đổi sang `oauth`. URL người dùng nhập thủ công (**Use my own HTTPS URL…**) sẽ không được CodeMCP tự công khai; phải cấu hình proxy/tunnel ngoài. Hostname `*.trycloudflare.com` bị từ chối ở đây. Extension gửi Named config cho gateway **trước** khi bật OAuth để tránh mở rồi đóng Quick Tunnel không cần thiết.

## Giới hạn và khắc phục sự cố

- **Không hỗ trợ CORS.** Browser client chạy trực tiếp ở trang web khác không gọi được endpoint; hosted client gọi từ server của họ.
- ChatGPT/Claude web cần HTTPS công khai. Quick Tunnel có hostname thay đổi nên không phù hợp issuer lâu dài; dùng Named Tunnel OAuth hoặc domain riêng.
- Hostname Quick Tunnel mới có thể cần khoảng nửa phút để hoạt động; thử lại nếu self-test quá sớm.
- `403` liên tục: header `Host` khác public hostname cấu hình; reverse proxy phải giữ nguyên Host.
- `401 invalid_token`: token đã hết hạn, bị thu hồi, thuộc issuer khác hoặc không phải OAuth token.
- **Waiting for approval** không kết thúc: cửa sổ không active, consent đóng hoặc timeout; yêu cầu bị deny sau tối đa 2 phút.
- **Port busy** (chỉ khi dùng URL HTTPS của riêng bạn): port cục bộ được cố định để route của proxy vẫn đúng. **Use my own HTTPS URL…** cũng hỏi port: nhập port khác rồi sửa route. Qua Named hoặc Quick Tunnel thì port không quan trọng, và port khác được dùng khi port đã lưu bị chiếm.
- `devLoopback` chỉ dành cho phát triển: cho phép issuer `http://127.0.0.1:<port>` hoặc `http://localhost:<port>` và Host local, không bật production.
- Chưa hỗ trợ: client secret cho client tự đăng ký (chỉ client do chủ máy tạo mới có), implicit/password grant, OpenID Connect ID token, chính sách scope riêng cho từng client.
- **Kiểm thử:** server, consent và ingress được test end-to-end với gateway thật + test window double (`crates/gateway/tests/ingress/oauth_http.rs`), qua tunnel giả lập (`oauth_tunnel.rs`). **Chưa xác minh** với HTTPS public host, Cloudflare route thật hoặc connector ChatGPT/Claude thật do môi trường test không có tài khoản/domain.

## Thao tác trong editor

OAuth được quản lý trong **Control Center → Authentication**, không cần một tool riêng:

1. **Enable OAuth:** bật **OAuth** ở tab **Sign-in** rồi lưu, hoặc chạy **CodeMCP: Enable OAuth…**. Không bắt nhập địa chỉ vì CodeMCP tự chọn Named OAuth hoặc Quick. **Use my own HTTPS URL…** chỉ dành cho hostname/proxy do bạn vận hành.
2. Không cần tạo route riêng nếu CodeMCP chọn Named/Quick. Nếu tự nhập URL, cấu hình proxy theo dòng **Route your tunnel or proxy to**.
3. **Copy MCP URL** hoặc **CodeMCP: Copy OAuth MCP URL** chỉ mở khi trạng thái **Ready** hoặc **awaiting approval**. **Test connection** cho biết Passed/Failed theo từng kiểm tra.
4. Thêm URL vào MCP client, để client tự đăng ký và chuyển đến OAuth.
5. **Approve lần đầu trong VS Code:** trang webview tự mở với tiêu đề `<client> wants to connect to this workspace`, mức xác minh client (**Verified document**, **Unverified/dynamic registration**, **Known client**), redirect URL/host, checkbox từng scope, workspace và đồng hồ đếm ngược. `Control` mặc định **không được chọn** và khi chọn sẽ cấp mọi quyền đang cung cấp; `Execute` và `Control` có cảnh báo rủi ro cao. Deny là mặc định; đóng trang, Escape, timeout, đổi workspace hoặc không mở được webview đều deny. Các yêu cầu xếp hàng lần lượt; dùng **CodeMCP: Review Pending OAuth Connection…** để trở lại trang.
6. **Quản lý quyền:** **CodeMCP: Show Authorized MCP Clients…** liệt kê client/scope/thời gian; Control Center dùng DataTable, 20 grant/trang, với **Revoke all** ở trên bảng, **Revoke** cho client đang hoạt động và **Delete** cho grant đã thu hồi. Grant từ workspace khác hiển thị `Denied: approved for another workspace`. Client bị thu hồi/hết hạn phải kết nối lại rồi được Approve lại.

Tab **Sign-in** của cùng trang chứa [phương thức xác thực](#phương-thức-xác-thực); token được quản lý ở tab **Bearer tokens**. Tắt xác thực cần xác nhận rủi ro và hiện banner trên trang/sidebar trong lúc tắt. Thay HTTPS issuer cũng yêu cầu xác nhận rằng mọi client cũ ngừng hoạt động.

Editor **không hiển thị, lưu hoặc log** access token, refresh token, authorization code, decision token và claim secret; trang consent cũng không giữ chúng. Xem [Giao diện editor](../guides/editor-ui.md) và [Hướng dẫn kết nối ChatGPT](chatgpt-setup.md).