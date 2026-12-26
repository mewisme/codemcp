# Kết nối CodeMCP với ChatGPT — hướng dẫn từng bước

**Ngôn ngữ:** [English](../../connections/chatgpt-setup.md) · **Tiếng Việt** · [Mục lục tiếng Việt](../README.md).

Hướng dẫn này mô tả hai cách **độc lập** để ChatGPT sử dụng CodeMCP trong VS Code:

- **Cách A — OpenAI Secure MCP Tunnel:** kết nối đi ra OpenAI, không cần tên miền công khai hay Cloudflare.
- **Cách B — Cloudflare Named Tunnel + OAuth:** cung cấp URL MCP HTTPS ổn định để ChatGPT kết nối và xin quyền trong VS Code.

**Chỉ cần chọn một cách.** Không dùng Tunnel ID của OpenAI làm hostname Cloudflare, và không dùng Cloudflare Tunnel Token làm API key OpenAI.

> Toàn bộ `example.com`, `mcp.example.com` và các khóa giả định dưới đây chỉ là ví dụ. Thay bằng domain và thông tin của bạn. Tên nút/nhãn có thể khác theo phiên bản giao diện; hãy đối chiếu nhãn tiếng Anh trong ngoặc.

## 0. Chuẩn bị CodeMCP

1. Cài CodeMCP trên **Microsoft Visual Studio Code**, mở folder dự án và tin cậy workspace (Trust).
2. Mở thanh bên **CodeMCP** → **Activate Here**. CodeMCP chỉ có một workspace được kích hoạt trên mỗi máy tại một thời điểm.
3. Mở **Control Center** → **Overview**. Xác nhận Gateway **Ready** và permission mode là **Ask for Approval** hoặc nghiêm ngặt hơn.
4. Giữ VS Code hoạt động trong quá trình ChatGPT kết nối và khi duyệt OAuth. Tunnel kết nối thành công **không** tự kích hoạt workspace.
5. Ban đầu chỉ cấp quyền `read`; chỉ bật `write`, `execute`, `network`, `control` khi thực sự cần.

## 1. Cách A — OpenAI Secure MCP Tunnel

CodeMCP tự mở kết nối **outbound** đến OpenAI bằng Rust gateway; không phải cài `cloudflared` hoặc mở inbound port. Cách này không phải ô **Server URL** của Custom MCP Server.

### 1.1 Tạo OpenAI Tunnel và lấy API key

Đăng nhập OpenAI Platform và chọn **đúng organization**.

| Bạn cần làm gì? | Link trực tiếp |
| --- | --- |
| **Tạo / quản lý Tunnel** | [OpenAI Platform — Tunnels](https://platform.openai.com/settings/organization/tunnels) |
| **Tạo Runtime API Key** | [OpenAI Platform — API keys](https://platform.openai.com/settings/organization/api-keys) |
| **Quản lý quyền truy cập Tunnel** | [Organization roles](https://platform.openai.com/settings/organization/people/roles) |
| **Quản lý Admin API key (không dùng cho CodeMCP)** | [Admin keys](https://platform.openai.com/settings/organization/admin-keys) |
| **Đăng ký MCP server trong ChatGPT** | [ChatGPT](https://chatgpt.com/) → **Plugins** |
| **Hướng dẫn chính thức** | [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) |

1. Truy cập **Tunnels** → tạo Tunnel (hoặc chọn Tunnel có sẵn) → sao chép **Tunnel ID** (còn gọi `tunnel_id`). **Đây không phải URL.**
2. Kiểm tra Tunnel đã được **associate** với **ChatGPT workspace** muốn sử dụng; Tunnel chỉ gắn với Platform organization có thể không hiển thị trong ChatGPT.
3. Vào **API keys** → tạo **Restricted API key** cho kết nối runtime, cấp **Tunnels Read + Use**. Sao chép khóa và lưu an toàn. Không dùng Admin API key cho CodeMCP.
4. Nếu không thấy nút tạo Tunnel hoặc bị từ chối quyền, liên hệ owner/admin để cấp **Tunnels Read + Manage** (tạo/chỉnh sửa) và **Tunnels Read + Use** (kết nối/sử dụng).
5. Không chia sẻ API key, không dán key vào issue, screenshot hoặc log.

Đường dẫn trong OpenAI Platform có thể yêu cầu đăng nhập hoặc quyền của tổ chức. CodeMCP không tự tạo Tunnel hoặc khóa thay người dùng.

### 1.2 Điền từng trường trong CodeMCP

Vào **Control Center → Connections → OpenAI**:

| Trường hiển thị | Nhập gì? | Ý nghĩa |
| --- | --- | --- |
| **Connect the OpenAI Secure MCP Tunnel** | Bật **On** sau khi nhập dữ liệu | Cấu hình `codemcp.openai.enabled`, mặc định tắt. |
| **Tunnel ID** | Dán chính xác Tunnel ID đã sao chép | `codemcp.openai.tunnelId`: 1–128 ký tự chữ, số, `_` hoặc `-`. Không nhập URL. |
| **API key** | Dán Restricted API key có quyền Tunnels Read + Use | Lưu trong VS Code SecretStorage, không ghi vào settings. Để trống lần sửa sau nếu muốn giữ key cũ. |

Chọn **Save** → bật Tunnel nếu chưa bật → **Test connection**. Khi thành công, trạng thái thành **connected**. Nếu hiện **credentials rejected**, kiểm tra key, Tunnel ID và quyền rồi chọn **Reconnect**. Tunnel connected nhưng chưa có workspace active vẫn có thể nhận lỗi `NotActive`.

### 1.3 Thêm OpenAI Tunnel vào ChatGPT

1. Mở [ChatGPT](https://chatgpt.com/) trên **web** → **Plugins** → dấu **+** → **Add custom MCP server**.
2. Nhập **Name** (ví dụ `CodeMCP`) và **Description** nếu muốn.
3. Trong mục **Connection**, chọn **Tunnel** (không chọn ô nhập Public Server URL).
4. Chọn Tunnel có sẵn hoặc nhập chính xác `tunnel_id`. Nếu không thấy Tunnel, kiểm tra liên kết ChatGPT workspace với Tunnel và quyền **Tunnels Read + Use**.
5. Cấu hình **Authentication** theo yêu cầu của màn hình, đọc cảnh báo, tích **I understand and want to continue** → **Create as a plugin**.
6. Kiểm tra các tool được phát hiện, sau đó thử gọi một tool đọc an toàn.

**Lưu ý:** cách A không dùng `https://mcp.example.com/mcp` và không yêu cầu thiết lập Cloudflare hoặc OAuth ở phần 2.

## 2. Cách B — Cloudflare Named Tunnel + OAuth

Cách B phù hợp khi muốn **hostname cố định** để dùng lâu dài.

| Thành phần | Giá trị mẫu | Dùng ở đâu? |
| --- | --- | --- |
| Domain trong Cloudflare | `example.com` | DNS của domain thuộc tài khoản bạn. |
| Public hostname | `mcp.example.com` | Cloudflare Public Hostname và CodeMCP Named Tunnel. |
| OAuth issuer / Public HTTPS address | `https://mcp.example.com` | Trang Authentication của CodeMCP; **không thêm** `/mcp`. |
| MCP server URL | `https://mcp.example.com/mcp` | Trường Server URL trong ChatGPT. |
| Cloudflare Service URL | Dùng nút **Copy** trong CodeMCP | Chỉ là giá trị tương thích cho cấu hình route trong Dashboard. |

### 2.1 Tạo Cloudflare Named Tunnel

1. Mở [Cloudflare Dashboard](https://dash.cloudflare.com/) → chọn account.
2. Mở **Zero Trust / Networks / Tunnels** (một số giao diện dùng **Networks → Connectors → Cloudflare Tunnels**).
3. Chọn **Create tunnel** → loại connector **Cloudflared** nếu có lựa chọn → đặt tên, ví dụ `codemcp-vscode`.
4. Chọn Tunnel loại **remotely managed** (quản lý trên Dashboard).
5. Ở trang cài đặt connector, sao chép **run token** trong lệnh `cloudflared service install ...`. **Chỉ copy token**, không copy toàn bộ câu lệnh.
6. **Không cần chạy hoặc cài `cloudflared`**: CodeMCP có connector Rust nhúng sẵn.

Phân biệt: **tên Tunnel**, **UUID**, **run token**, **public hostname** và **MCP URL** là các giá trị khác nhau. Token Named Tunnel của CodeMCP cần **run token**, không phải UUID.

### 2.2 Cấu hình từng trường trong CodeMCP — Cloudflare Named

Mở **Control Center → Connections → Cloudflare Named**:

| Trường CodeMCP | Giá trị cần nhập | Ghi chú |
| --- | --- | --- |
| **Set token** (hộp thoại riêng) | Dán run token vừa lấy | Được lưu an toàn; dùng **Update** để thay, **Delete** để xóa. |
| **Public hostname** | `mcp.example.com` | **Chỉ nhập hostname**. Không có `https://`, port hoặc `/mcp`. |
| **Who may call** | **OAuth** | ChatGPT sẽ đăng nhập qua OAuth của CodeMCP, không phải Cloudflare Access. |
| **Access team domain** | Không cần | Chỉ áp dụng khi chọn **Cloudflare Access**. |
| **Access audience (AUD)** | Không cần | Chỉ áp dụng trong Access mode. |
| **Allowed callers** | Không cần | Danh sách email/service token dành riêng cho Access mode. |
| **Tool categories exposed** | Không áp dụng ở OAuth mode | Quyền của OAuth do scopes của CodeMCP quyết định. |
| **Allowed browser origins** | Để trống | Chỉ thêm origin HTTPS khi có lý do cụ thể. |
| **Connect the Cloudflare Named Tunnel** | **On** | Lưu các field xong rồi bật công tắc và xác nhận kết nối công khai. |

**Sửa** ở tab đó mở trình sửa biểu mẫu Named Tunnel cho hostname và các field truy cập; token và công tắc bật/tắt vẫn nằm trên
trang Connections.

Khi route chưa thiết lập, trạng thái có thể là **Waiting for remote configuration**. **Ready** chỉ có nghĩa connector đã đăng ký và nhận route từ Cloudflare, **chưa đảm bảo** URL từ Internet hoạt động.

### 2.3 Khai báo Public Hostname trong Cloudflare

Vào Tunnel đã tạo → **Public Hostnames** hoặc **Published Application Routes** → thêm route mới.

| Trường Cloudflare | Nhập giá trị |
| --- | --- |
| **Subdomain** | `mcp` |
| **Domain** | `example.com` |
| **Path** | Để trống |
| **Service Type** | `HTTP` |
| **Service URL / URL** | Dán giá trị từ **CodeMCP → Service URL for the Cloudflare Dashboard route → Copy** |
| **Additional settings** | Để mặc định, trừ khi có yêu cầu rõ ràng |

Public hostname phải là **`mcp.example.com`**, khớp với hostname trong CodeMCP. Không đưa `/mcp` vào ô hostname/path/Service URL của Cloudflare.

**Vì sao Service URL trông như địa chỉ localhost?** CodeMCP xử lý request Cloudflare ngay trong gateway qua connector nhúng. Cloudflare Dashboard vẫn yêu cầu một URL HTTP hợp lệ, nhưng CodeMCP **không gọi đến địa chỉ đó**, không mở local origin listener và không cần mở port. Setting `codemcp.cloudflare.named.originPort` đã lỗi thời và bị bỏ qua.

**Không cấu hình Cloudflare Access application** hoặc trang đăng nhập Access phía trước hostname dùng cho OAuth; ChatGPT không cung cấp Access JWT cho OAuth của CodeMCP.

### 2.4 Bật OAuth trong CodeMCP

Mở **Control Center → Authentication**:

1. Ở tab **Sign-in**, bật **OAuth** rồi lưu.
2. Nếu dùng Named Tunnel thì **để trống custom HTTPS URL** để CodeMCP tự chọn hostname Named. Nếu tự nhập, dùng chính xác `https://mcp.example.com`, **không thêm `/mcp`**.
3. Xác nhận thay đổi. Nếu hiện **Switch to the Named Tunnel**, chọn Named (không chọn Quick Tunnel).
4. Kiểm tra trạng thái **Ready**, **Public HTTPS address** = `https://mcp.example.com`, và **MCP URL** = `https://mcp.example.com/mcp`.
5. Chọn **Run discovery check** → xem từng mục **Passed / Failed**. Đây là tự kiểm tra metadata, chưa chứng minh ChatGPT đã xác thực thành công.
6. Chọn **Copy MCP URL**; dán URL này vào ChatGPT ở bước 3.

**Không dán** `http://127.0.0.1:...` vào ChatGPT — đó là địa chỉ local. ChatGPT tự tìm endpoint authorization/token theo OAuth metadata; không phải tự dựng callback URL.

### 2.5 Bảng các URL quan trọng

| URL mẫu | Ý nghĩa |
| --- | --- |
| `https://mcp.example.com/mcp` | **MCP Server URL** nhập vào ChatGPT. |
| `https://mcp.example.com` | **OAuth issuer / Public HTTPS address**. |
| `https://mcp.example.com/.well-known/oauth-protected-resource` | Metadata của tài nguyên được bảo vệ (client có thể dùng biến thể theo resource). |
| `https://mcp.example.com/.well-known/oauth-authorization-server` | Metadata máy chủ OAuth. |

URL của authorization endpoint, token endpoint, dynamic client registration và revocation phải lấy từ **metadata server trả về**, không tự đoán. OAuth callback/redirect do client đăng ký, không phải URL mặc định do người dùng tự nhập.

### 2.6 Quyền OAuth và cửa sổ cấp phép

| Scope | Cho phép |
| --- | --- |
| `read` | Đọc workspace; nên bật đầu tiên. |
| `write` | Sửa và ghi file. |
| `execute` | Chạy lệnh/process. |
| `network` | Thao tác có mạng. |
| `control` | Thao tác quản lý/rủi ro cao. |

Khi ChatGPT xin kết nối, CodeMCP mở **OAuth consent webview** trực tiếp trong VS Code đang giữ active workspace. Kiểm tra tên client, redirect host, scopes yêu cầu và workspace, sau đó **Approve** những quyền thực sự cần. Bạn có thể giảm phạm vi quyền; đóng hoặc bỏ qua form sẽ **Deny**. Vào **Authentication → Authorized clients** để xem hoặc **Revoke / Revoke all**. Token OAuth không vượt qua permission mode và các phê duyệt của công cụ.

## 3. Thêm MCP server vào ChatGPT bằng Cloudflare + OAuth

Phần này dành cho **cách B**. Mở [ChatGPT trên web](https://chatgpt.com/) → **Plugins** → **+** → **Add custom MCP server** (tên màn hình có thể thay đổi theo tài khoản). Việc tạo custom server phụ thuộc quyền quản trị/workspace và plan.

| Trường trên ChatGPT | Giá trị mẫu | Ghi chú |
| --- | --- | --- |
| **Name** | `CodeMCP` | Tên hiển thị của kết nối. |
| **Description** | `Access my active VS Code workspace through CodeMCP` | Không bắt buộc; tránh thông tin riêng tư. |
| **Connection / Server URL** | `https://mcp.example.com/mcp` | Dán URL sao chép bằng **Copy MCP URL**. **Không** dùng issuer hay Cloudflare Service URL. |
| **Authentication** | **OAuth** | Không dùng Cloudflare connector token làm credential. |
| **OAuth client ID / secret** (nếu có) | Theo luồng đăng ký client được ChatGPT hỗ trợ | Không tự tạo client secret nếu CodeMCP không cung cấp. |
| **Các trường tùy chọn khác** | Để mặc định nếu không có yêu cầu cụ thể | Không tự điền callback/redirect URL. |

1. Xem cảnh báo và tích **I understand and want to continue**.
2. Chọn **Create as a plugin** hoặc nút lưu tương ứng.
3. Nếu trình duyệt yêu cầu đăng nhập/xác thực OAuth, thực hiện tiếp.
4. Quay về VS Code → duyệt trang **OAuth consent**.
5. Trở lại ChatGPT, xác nhận danh sách tool đã được phát hiện. Thử một lệnh **read-only** trước.

Nếu tài khoản không có lựa chọn tạo Custom MCP Server, kiểm tra quyền workspace hoặc nhờ quản trị viên hỗ trợ.

## 4. Checklist kiểm tra từ đầu đến cuối

1. **VS Code:** Gateway `Ready`, workspace `Active`, permission mode đúng.
2. **Cloudflare (cách B):** Named Tunnel `Ready`, đã nhận route, hostname khớp.
3. **OAuth (cách B):** `Ready`, **Run discovery check** đều Passed.
4. **ChatGPT:** kết nối được tạo bằng **Tunnel ID (cách A)** hoặc **MCP Server URL (cách B)**.
5. **Approval:** duyệt consent trong đúng workspace; chỉ cấp scope cần thiết.
6. **Tools:** gọi thử đọc file, kiểm tra **Activity & Call History** của CodeMCP.

## 5. Xử lý lỗi thường gặp

| Hiện tượng | Hướng xử lý |
| --- | --- |
| OpenAI `credentials rejected` | Kiểm tra Tunnel ID, Restricted API key, quyền `Tunnels Read + Use`, chọn **Reconnect**. |
| OpenAI `connected` nhưng tool `NotActive` | Chạy **Activate Here** trên workspace cần thao tác. |
| Tunnel không xuất hiện trong ChatGPT | Kiểm tra Tunnel đã associate đúng ChatGPT workspace và người thêm plugin có quyền sử dụng. |
| Cloudflare `Waiting for remote configuration` | Kiểm tra Public Hostname route trong đúng Named Tunnel trên Dashboard. |
| Cloudflare `auth failed` | Kiểm tra run token, không dùng Tunnel UUID hoặc nguyên lệnh cài đặt. |
| Cloudflare `retrying` | Kiểm tra firewall cho UDP/7844; CodeMCP hiện dùng QUIC, không tự fallback HTTP/2. |
| OAuth hoặc URL trả `403` | Kiểm tra hostname, `Who may call = OAuth` và không có Cloudflare Access chặn đường. |
| MCP trả `401` | Request chưa kèm access token có thể trả 401 đúng thiết kế để client khởi động OAuth; thử kết nối qua ChatGPT. |
| **Run discovery check** thất bại | Kiểm tra HTTPS, DNS, issuer và các metadata OAuth được công bố. |
| Không thấy trang **OAuth consent** | Giữ VS Code mở, active workspace; vào **Review pending connection…**. |
| ChatGPT không kết nối được | URL phải là `https://.../mcp`; đảm bảo hostname public hoạt động và tài khoản cho phép Custom MCP. |
| Đổi public hostname xong mất quyền | OAuth issuer đã đổi; phải kết nối và cấp quyền lại. |
| Đọc được nhưng không ghi/chạy lệnh | Kiểm tra OAuth scope, permission mode và approval của tool; không tắt bảo vệ chỉ để vượt lỗi. |

## 6. An toàn và quản lý quyền

- Không đăng công khai OpenAI API key, Cloudflare Tunnel token hoặc OAuth token.
- **Tunnel token** chỉ chứng minh CodeMCP là connector của Cloudflare; nó không phải tài khoản ChatGPT.
- **Cloudflare Access** và **CodeMCP OAuth** là hai cơ chế khác nhau; không ghép Access vào hostname OAuth.
- Bắt đầu với `read`, chỉ cấp thêm `write`, `execute`, `network`, `control` khi cần.
- **Named Tunnel** phù hợp production vì hostname ổn định; **Quick Tunnel** chỉ nên dùng thử.
- Thu hồi các client không dùng nữa tại **Authentication → Authorized clients**.

## 7. Tài liệu tham khảo

- [Bản hướng dẫn tiếng Anh (mặc định)](../../connections/chatgpt-setup.md)
- [OpenAI Secure MCP Tunnel — chi tiết (English)](../../connections/openai-tunnel.md)
- [Cloudflare Tunnels — chi tiết (English)](../../connections/cloudflare.md)
- [OAuth — chi tiết (English)](../../connections/oauth.md)
- [Danh mục cấu hình (English)](../../reference/configuration.md)
- [Cloudflare Dashboard](https://dash.cloudflare.com/)
- [Tài liệu chính thức OpenAI Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
- [Tài liệu OpenAI về thêm custom MCP server](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
- [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)
