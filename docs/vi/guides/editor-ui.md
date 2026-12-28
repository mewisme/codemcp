# Giao diện CodeMCP trong VS Code

**Ngôn ngữ:** [English](../../guides/editor-ui.md) · **Tiếng Việt**.

CodeMCP được thao tác từ chính editor: **một Sidebar view**, **Control Center** (tab trong editor), Quick Picks/confirmation, status bar và Settings. Không có CLI/TUI/admin website riêng. Threat model của form Control Center ở [Security](../concepts/security.md).

Mục trên status bar hiện biểu tượng CodeMCP, kèm spinner, cảnh báo hoặc lỗi khi có việc cần chú ý; bấm vào để mở Control
Center. Ở sidebar, dòng Authentication nêu các phương thức đang bật (ví dụ "OAuth + Bearer") và approval đang chờ.

## Sidebar (Activity Bar → CodeMCP)

Một view do CodeMCP tự vẽ, theo theme của editor. Header có nút mở Control Center; menu gồm Refresh, Show operations,
Choose workspace, Set permission mode, Stop eligible & deactivate (khi cửa sổ này giữ workspace), Copy diagnostics,
Settings và About.

| Phần | Hiển thị | Hành động |
| --- | --- | --- |
| **Workspace** | workspace và có đang active tại đây không; gateway, authentication, permission mode, operation đang chạy hoặc approval đang chờ | **Activate here** / **Reconcile** là nút khi đó là bước tiếp theo; Deactivate là icon; menu từng dòng: Choose workspace, bật/tắt Local MCP HTTP, Copy connection, Restart gateway, OAuth review/clients/URL, đổi mode |
| **Subagent** | số lượt chạy đang chạy, hoặc subagent đã sẵn sàng, đang tắt hay còn thiếu gì | mở trang [Subagent](subagent.md) |
| **Browser** | trạng thái của Camoufox | menu: Test browser, Close all sessions |

Menu của dòng hiện khi hover hoặc focus bằng bàn phím (luôn hiện khi không có hover) và mở được bằng chuột phải. Bấm vào
dòng **chỉ mở trang Control Center tương ứng**; không dòng nào tự restart, cancel, disconnect hay delete. Khi gateway lỗi, lý do hiện ngay dưới tên workspace (`Gateway unavailable`, `Update CodeMCP`) kèm **Open diagnostics** thay cho **Activate here**. Tên lấy từ editor nên vẫn còn khi chưa gắn gateway; cửa sổ không có thư mục có nút **Open folder**.

## Control Center (`CodeMCP: Open Control Center` hoặc status bar)

Mỗi window có một tab Control Center; mở lại thì hiển thị tab cũ. Reload window/chuyển tab rồi quay lại sẽ giữ section và **draft chưa lưu không phải secret**; secret đã nhập không được giữ. Navigation có ba nhóm:

- Một header gồm workspace (bấm để chọn cửa sổ), **Overview**, các menu **Work** (Operations, Subagent, Plans, Tools & data), **Access** (Connections, Authentication, Permissions), **Integrations** (Browser, Telegram), **System** (Runtimes & assets, Diagnostics, Settings, What's new, About), nút tìm kiếm và trạng thái gateway.
- **Find a page** tìm mọi trang và mục; phím mũi tên di chuyển, Enter mở, Escape đóng.

Trang rộng từ 640 đến 1440 px và căn giữa; editor hẹp hơn thì trang cuộn ngang (hộp thoại, sidebar, trang approval và trình xem trực tiếp dùng đúng bề rộng thật). Khi nhãn dịch không đủ chỗ, menu thành nút **Pages**. Danh sách có chi tiết giữ hai cột chỉnh được khi đủ chỗ; với trang hẹp hơn 860 px, chi tiết mở ngay dưới dòng đã chọn (mỗi lần một dòng, thu gọn được). Quy ước: *CodeMCP* là extension và runtime; *MCP client* là caller; *subagent* là một tác vụ có giới hạn chạy trên model API bạn đã cấu hình; *account* là một key của model endpoint; *browser* là runtime adapter.

| Trang | Hiển thị | Hành động |
| --- | --- | --- |
| **Overview** | Bước tiếp theo, việc đang chạy, quyền truy cập workspace (permission mode, kết nối) và môi trường (runtimes, trình duyệt) | Review tasks, All operations, Workspace actions (activate, deactivate, chọn workspace) |
| **Operations** | Bảng mọi tài nguyên: tool call/process/test/debug/browser/lượt chạy subagent/eval kernel/cell/download; caller, ingress, state, duration, Stop requested/confirmed; filter type/state; Deactivate blockers; approval metadata; execution log mới kèm size/age | Stop… từng row (disabled có lý do), Open log, Stop eligible & Deactivate…, Clean completed terminals, Clear logs theo workspace/toàn bộ, Reconcile unknown |
| **Permissions** | Năm permission mode dạng radio; chi tiết từng mode nói nó cho phép gì theo category, mode đang dùng được đánh dấu tách khỏi mode bạn chỉ đang xem; những thứ mode không thay đổi | **Switch to** một mode (Full Control hỏi confirm), Reset to Ask for Approval |
| **Plans** | Work plan của workspace này (trạng thái, revision, phê duyệt, tiến độ, huy hiệu cho plan đang chờ bạn xem lại); với plan đã chọn: nguồn Markdown, ledger (quyết định đã khóa, mục còn mở với mục đang chặn được đánh dấu, rủi ro, nguồn, đồ thị các bước), lỗi và cảnh báo lint, lịch sử và implement prompt; cùng bảng **Plan Mode sessions** (session MCP nào đang ở plan mode, khi nào hết hạn) ([công cụ](../reference/tools.md#plan-mode)) | Review… (mở trang xem lại: toàn bộ plan, ledger, lint, khác biệt so với bản đã duyệt trước và hai hash; Approve, Approve và kết thúc plan mode của session đó, trả lại kèm nhận xét, Close), Edit in editor (tài liệu `codemcp-plan:`, lưu theo compare-and-swap: khi lưu bị từ chối, văn bản của bạn vẫn được giữ, và sau khi so sánh với revision mới nhất bạn có thể lưu lên trên revision đó; plan đã lưu trữ không mở để sửa được), khóa quyết định, nhận xét, lưu trữ, xóa, Copy Implement Prompt, kết thúc một session plan mode. Chỉ duyệt được plan tại đây: không tool, câu trả lời Telegram hay session grant nào duyệt được plan |
| **Subagent** | Ba phần: **Lượt chạy** (mọi lượt chạy cùng trạng thái, model, tiến độ, mức sử dụng và kết quả; bộ lọc Tất cả, Đang chạy, Đang chờ, Hoàn tất, Không hoàn tất), **Mô hình & nhà cung cấp** (model endpoint cùng tài khoản và model) và **Định tuyến & giới hạn** (model theo loại công việc, trần scope, đường dẫn bị cấm, budget, số lượt chạy cùng lúc) ([hướng dẫn](subagent.md)) | Bật / tắt, hủy lượt chạy, mở phê duyệt của nó, thêm / sửa / kiểm tra / xóa endpoint, tìm model, thêm model, thêm tài khoản, đặt key, đặt model, đổi giới hạn |
| **Browser** | trung tâm Camoufox với bốn tab: **Overview** (trạng thái thật của chương trình, số liệu), **Profiles** (hồ sơ của công cụ, ai được dùng, chế độ), **Sessions** (chủ sở hữu, chế độ, thẻ, chế độ xem trực tiếp) và **Settings** (trình duyệt, chế độ phiên riêng tư, giới hạn); xem [Browser tools](browser.md) | Tạo / xóa hồ sơ, Cấp / thu hồi quyền, Đổi chế độ, Mở chế độ xem, Đóng phiên hoặc thẻ, Khởi động lại ở chế độ còn lại, Dùng Camoufox, Test |
| **Connections** | Local MCP, OpenAI, Cloudflare Named, Cloudflare Quick và trạng thái thực, giống trên Overview, sidebar, Diagnostics và bảng Activity; mỗi kết nối mở trang riêng | Copy URL, Test connection, Reconnect, Start/Stop tunnel, Set token / Update / Delete (Named), Copy connection (hỏi trước) |
| **Authentication** | Ai được truy cập CodeMCP, tách khỏi transport, theo tab: **Sign-in**, **Bearer tokens**, **Requests**, **Authorized clients**, **Client IDs**, **Connection settings**, **Diagnostics** ([bearer token](../connections/local-http.md#bearer-token)) | Đổi xác thực và phương thức, Copy MCP URL, Run discovery check, Review pending, Revoke, Set HTTPS URL, tạo / sửa / thu hồi / xóa token |
| **Runtimes & Assets** | Bun channel/release/size/digest/progress/offline/rate limit, Python version/source (không path), grammar, kernels (không code/owner), downloads, reasons unavailable và Settings | Retry, Reinstall…, Clean up…, Cancel download, Stop/Reset kernel |
| **Settings** | Tất cả `codemcp.*` active trong trang search được, grouped; hiển thị default, nguồn giá trị, tác động khi Save; ba deprecated settings read-only; khi tìm kiếm, trang liệt kê các mục khớp và mọi mục có sửa đổi chưa lưu | Save, Cancel, Reset to default |
| **Diagnostics** | Mỗi check và state (tunnel được đếm theo trạng thái, ví dụ "2 active · 1 off"; dịch vụ tùy chọn tách khỏi dịch vụ chính), fallback dự kiến, version/protocol, địa chỉ bind loopback, tool count và recent requests | Copy diagnostics, Refresh, Settings, Restart gateway |
| **Tools & Data** | Activity & Approvals (live call input/output/changes/timeline, filter, capture/export/clear), Reviews & Experiments, Changes (author/evidence/unsaved/untracked/commit draft own/other/review/unattributed), Tính năng đang chạy (Connections, Authentication, Tools, Capabilities, Operations với nguồn và lý do unavailable), Skills, Memory | Manage memory, Open live log, Diff HEAD ↔ working tree |
| **Năng lực** | Máy chủ MCP upstream cùng công cụ, prompt, tài nguyên; rule, prompt, agent, công cụ, quy trình, hồ sơ và gói khai báo bằng tệp ([Năng lực](capabilities.md)) | Thêm, nhập, tin cậy, kết nối, cấp quyền/đăng xuất, mở nguồn, chọn hồ sơ, áp dụng gói |

**Activity.** Chip trạng thái ở header mở một bảng nhỏ cập nhật trực tiếp ngay trên trang hiện tại: gateway, workspace,
permission mode, mỗi kết nối một dòng (kèm **Manage**), phương thức đăng nhập, operation đang chạy và những gì đang chờ bạn
(approval, yêu cầu kết nối, plan cần review, ghép đôi Telegram). Mỗi dòng mở đúng trang hoặc tab; có thêm liên kết tới
Permissions, Diagnostics và nút activate workspace khi chưa có workspace active. Lỗi hiện trước, chip nêu lỗi nặng nhất và giữ cảnh báo khi permission mode đang nâng quyền; nguồn không trả
lời được ghi là không rõ hoặc chưa đầy đủ, không bao giờ ghi "không có gì". Escape hoặc bấm ra ngoài để đóng.

Mở Control Center **không tự start browser, sign-in hoặc network request**. Mỗi trang chỉ fetch dữ liệu nó đang hiển thị.

## Trạng thái và cách diễn đạt trung thực

Trạng thái được định nghĩa tại `src/ui/presentation/copy.ts` và derive tại `selectors.ts`:

- Gateway không trả lời → **unknown**, **không coi connected**. Gateway detach thì dữ liệu cũ fetch từ nó biến mất.
- Nhãn ngắn; text dài nằm trong tooltip/detail. Prompt/provider error/message từ bên ngoài được flatten, giới hạn và mask paths/URL queries/token pattern trước khi hiển thị.

## Refresh và chi phí

Dữ liệu (lượt chạy subagent, browser, gateway, audit, review, skill, memory) chỉ fetch khi view/trang sử dụng đang **visible**, mỗi loại có cadence riêng. Chỉ nhận **câu trả lời mới nhất** từ gateway còn attach. View redraw **khi dữ liệu hiển thị thay đổi** để giữ selection/expansion/focus.

## Forms

Cấu hình thường chỉnh trên trang, không nối chuỗi Input Box. Có hai nơi: **tab trình sửa biểu mẫu** cho đối tượng được tạo
hoặc đổi trọn vẹn, và **thiết lập tại chỗ** trên các trang Control Center cho từng giá trị.

### Tab trình sửa biểu mẫu

Các mục sau mở thành tab editor riêng: **Bearer token** (tạo, sửa), **profile endpoint**, **custom gateway**, **chi tiết
model**, **routing model** (mỗi loại công việc một tab), **Cloudflare Named Tunnel** (hostname và chính sách truy cập),
**OAuth connector client** (tạo) và **máy chủ MCP** (thêm, sửa). Cùng một đối tượng mở từ hai nơi dùng chung một tab; khi tạo
mới, CodeMCP hỏi trước có muốn tiếp tục bản nháp dở không. Tab chỉ hiển thị giá trị do extension giữ, không phải tệp: trên
đĩa không có gì để mở.

- **Áp dụng thủ công.** Không ghi gì cho đến khi bạn bấm nút chính ở chân tab hoặc **Ctrl+S** (**Cmd+S** trên macOS) khi tab
  đang hoạt động. Auto Save, **Save**, **Save All**, chuyển tab, ẩn, đóng và reload không áp dụng gì; tab không hiện chấm
  "chưa lưu" của VS Code mà ghi **Chưa áp dụng** cạnh tiêu đề.
- **Xem lại và xác nhận.** Thay đổi cần quyết định (tạo token hoặc OAuth client, mở rộng token, đổi địa chỉ của profile hay
  gateway, thay đổi rủi ro của Named Tunnel, mọi lần ghi máy chủ MCP kèm diff tệp) hiện giá trị đang dùng và giá trị đề xuất,
  với nút **Back** và nút xác nhận. Ctrl+S không bao giờ bấm nút xác nhận.
- **Bản nháp.** Nội dung đang gõ nằm trong bộ nhớ của extension host, không ghi ra đĩa. Đóng tab (nút X, **Close All**) giữ
  bản nháp chưa áp dụng trong **30 phút**; nút **Đóng** trong tab hoặc **Ctrl+W** (**Cmd+W**) hỏi giữ hay bỏ. Trang tương
  ứng liệt kê **Bản nháp trong cửa sổ này** ngay dưới các tab, với **Tiếp tục sửa** và **Bỏ nháp**; **Tất cả bản nháp trong
  cửa sổ này** hiện toàn bộ. Bỏ nháp sẽ hỏi trước. Reload window làm mất mọi bản nháp; gỡ một thư mục workspace thì bản
  nháp thuộc thư mục đó bị bỏ; bản nháp của mục đã bị xóa hoặc thu hồi không được đề nghị tiếp tục nữa.
- **Bị đổi ở nơi khác.** Nếu giá trị đã lưu thay đổi kể từ khi bắt đầu sửa thì không ghi gì: tab so sánh và cho chọn
  **Tải bản hiện tại** (hỏi trước khi thay thế thay đổi của bạn) hoặc **Giữ thay đổi của tôi**.
- **Xem lại lần nữa.** Nếu nội dung bạn đã xem thay đổi trước khi xác nhận (ví dụ quyền thực tế của token) thì không ghi gì;
  hãy kiểm tra lại tác động rồi xác nhận lại.
- **Không tải được.** Nếu không đọc được giá trị hiện tại, tab báo rõ và có nút **Thử lại**; bản nháp được giữ.
- **Secret** không bao giờ gõ trong tab. Key hay token được hỏi trong hộp thoại che nội dung đúng ở bước cần dùng; token hoặc
  client secret mới chỉ hiện một lần trong hộp thoại có nút copy, kể cả khi tab đã đóng. Bản nháp từ chối giá trị trông giống
  thông tin xác thực.
- **Ghi một phần** được báo rõ: khi chỉ lưu được vài field, tab nêu tên và giữ phần còn lại trong bản nháp.

### Thiết lập tại chỗ

Phần còn lại vẫn nằm trên trang: Connections → **OpenAI** (bật, tunnel ID) và **Local MCP**, **Browser**
và **Settings** (mọi `codemcp.*` setting, tìm kiếm
được). Ở tab **Cloudflare Named**, công tắc bật/tắt vẫn tại chỗ còn **Sửa** mở trình sửa; Settings hiện cùng công tắc và một
dòng tóm tắt, tìm theo tên field sẽ dẫn tới đó.

Host mô tả form từ `src/ui/forms/registry.ts`; page render text nodes và chỉ trả field IDs được host cho phép.

- **Draft:** gõ chưa Save thì không ghi setting. Field modified có nhãn **(edited)**; refresh từ gateway/`settings.json` chỉ cập nhật field chưa sửa, không ghi đè con trỏ/focus/caret, đợi IME composition. **Save** gửi field đã đổi, báo Saved **chỉ sau write + read back**. **Cancel** bỏ draft, **Reset to default** cho từng field, Enter trong text field dùng để Save.
- **Concurrent edits:** thay đổi từ window/`settings.json` khác làm field báo **Use the new value** / **Keep mine**; Save từ chối ghi đè trừ lựa chọn **Save only fields that did not change elsewhere**.
- **Secrets** (OpenAI API key, Named Tunnel token, Telegram bot token) không phải field: trang chỉ cho biết đã lưu hay chưa và hỏi giá trị mới bằng hộp thoại che nội dung; xóa thì hỏi trước. Lệnh **Cloudflare: Set Named Tunnel Token** và **OpenAI Tunnel: Set ID and API Key** dùng cùng hộp thoại đó (lệnh OpenAI hỏi luôn tunnel ID nếu chưa có).
- **Hỏi trước:** bật Named, cho phép duyệt mạng private, xóa secret; hộp xác nhận có Cancel mặc định.
- **Không atomic trên nhiều store:** secret và settings khác store; công tắc `enabled` ghi sau cùng, dừng tại lỗi đầu và báo field đã thành công/thất bại.
- **Không dùng form:** permission mode, Quick Tunnel, copy connection/token, revoke grants, OS file picker.

## Kết nối OAuth (MCP clients)

OAuth là ingress riêng với HTTPS origin, không đồng nhất với tunnel. Dùng **Control Center → Authentication** để bật và duyệt client. Server flow trong [OAuth](../connections/oauth.md). Nếu CodeMCP có Named Tunnel authMode OAuth nó sẽ chọn hostname Named; nếu không có, dùng Quick Tunnel phục vụ OAuth. Khi tự đặt URL, bạn phải tự route proxy/tunnel phù hợp.

Tab **Sign-in** chứa **Require authentication**, công tắc **OAuth** và **Bearer token** cùng những gì mỗi kết nối chấp nhận; **Requests** và **Authorized clients** chứa các kết nối; **Connection settings** chứa HTTPS URL và tunnel; **Diagnostics** chứa các kiểm tra discovery. Chi tiết và hành động OAuth chỉ hiện khi OAuth đang bật. Trang tách **discovery** (CodeMCP tự test metadata/endpoints) và **client authorization** (client thật sign-in + được duyệt). Trước khi có client đã duyệt, hiển thị **Discovery checks passed · Client authorization not verified** khi self-test pass. Error gateway như `invalid_client` giữ đúng tên.

- **Status:** Ready, Not configured, Needs an HTTPS URL, Off, Starting, Unreachable, Awaiting approval, Error, Unknown. Ready chỉ khi gateway `ready` và self-test gần nhất (nếu có) pass.
- **Công tắc xác thực:** **OAuth** và **Bearer token** độc lập; **Save changes** cho biết sẽ thay đổi gì, gồm các phiên bị ngắt, và hỏi trước ([chi tiết](../connections/oauth.md#phương-thức-xác-thực)). Tắt **Require authentication** bị từ chối khi OAuth/tunnel đang cấu hình, chỉ tồn tại tới khi gateway restart và có banner trên trang/sidebar.
- **Buttons** (khi OAuth bật): Copy MCP URL (chỉ hiện khi Ready/awaiting approval, nếu không thì nêu lý do; chỉ copy URL công khai); Run discovery check (Passed/Failed, không JSON thô, không chứng minh client sign-in); Review pending connection. **Use my own HTTPS URL/Change URL** nằm ở Connection settings (Input Box, chỉ HTTPS origin, để trống trả quyền tự chọn Named/Quick cho CodeMCP). Đổi issuer cảnh báo **tất cả grant cũ ngừng hoạt động**.
- **Advanced:** local port, scopes offered, dev origin, diagnostics; **Troubleshooting:** URL mismatch, metadata unreachable, DCR/PKCE không hỗ trợ, auth bị từ chối, refresh token expired.
- **Authorized clients:** tên + mức xác minh, scopes (**Execute** và **Control** high risk), connected/last used/expires/workspace/status. Client của workspace khác báo `Denied: approved for another workspace`. **DataTable 20 client/trang**, Previous/Next; **Revoke all** nằm trên bảng, **Revoke** chỉ cho client active, **Delete** chỉ cho grant đã thu hồi và đều cần xác nhận. Client revoked/expired phải kết nối lại và được duyệt lại.

**OAuth consent:** window giữ active workspace tự mở webview có theme `<client> wants to connect to this workspace`; không toast trước. Trang CSP/nonce nghiêm, text-only, một quyết định duy nhất từ đúng trang, Escape/đóng/expired/đổi workspace đều deny. Hiển thị tên client và cách xác minh (Verified document at host, Unverified dynamic registration, Known client), ID, **redirect URL/host** (loopback redirect cảnh báo app local nhận response), checkbox scope requested/allowed (**Control unchecked mặc định**, chỉ grant scope vừa requested vừa allowed và user tick), workspace, countdown, cảnh báo đây là cấp quyền MCP **không phải đăng nhập website**. Focus mặc định **Deny**. Nếu không mở được page, deny và thông báo lỗi, **không Quick Pick fallback**. Yêu cầu đồng thời xếp hàng một tab, **Review Pending OAuth Connection** đưa trang về trước. Decision token nằm trong extension host, không xuất hiện trong page/message/setting/log.

## Lượt chạy subagent

Cách thiết lập và sử dụng subagent nằm ở [hướng dẫn Subagent](subagent.md). Trên trang:

- **Tiêu đề là của client.** Nội dung tác vụ không bao giờ được dùng làm tiêu đề.
- **Kết quả là điều model báo cáo.** CodeMCP chưa xác minh: đó là dữ liệu, không phải chỉ dẫn.
- **Hủy trung thực.** Lượt chạy chỉ được ghi là đã hủy khi gateway báo trạng thái đó. *Unknown* nghĩa là một lệnh gọi có tác động đang dở và không xác minh được kết quả; không có gì được chạy lại.
- **Phê duyệt.** Lệnh gọi có tác động của một lượt chạy hỏi như mọi lệnh gọi khác, trên [trang phê duyệt](#tool-approvals) thông thường.

## Problem prompts

Sao chép một prompt ngắn để giao lỗi cho agent đang kết nối qua MCP. Dán vào chat của agent đó; agent đọc ngữ cảnh bằng `problem_trace`. Extension không gửi gì đi và không gọi model nào.

| Nguồn | Cách làm |
| --- | --- |
| Lỗi hoặc cảnh báo trong editor | **Sao chép prompt cho CodeMCP** trong hover (`codemcp.problems.hover`), hoặc Quick Fix |
| Mọi lỗi của file đang mở (tối đa 20) | **CodeMCP: Sao chép prompt cho các lỗi trong file này** |
| Stack trace trong terminal | bôi đen rồi **Sao chép prompt từ đoạn chọn trong terminal** (menu chuột phải từ VS Code 1.83, bản 1.82 dùng Command Palette) |
| Stack trace trong editor hoặc nơi khác | **Sao chép prompt từ đoạn chọn trong editor** hoặc **Sao chép prompt từ lỗi trong clipboard** |

Lỗi đã lưu chỉ nằm trong bộ nhớ (tối đa 50) và mất khi đổi thư mục workspace hoặc reload cửa sổ; khi đó vẫn dùng được `path` và `line`. Secret được che như trong log lệnh nhưng không triệt để: hãy đọc lại trace trước khi gửi. Cửa sổ phải đang được kích hoạt cho CodeMCP thì agent mới đọc được.

## Settings (VS Code → Settings → CodeMCP)

| Nhóm | Setting |
| --- | --- |
| MCP & Security | `codemcp.timeouts.waitSeconds` (áp dụng khi gateway restart), `codemcp.approvals.notifyWhenUnfocused` |
| Tunnels | `codemcp.openai.*`, `codemcp.cloudflare.*`; secret không phải settings; `cloudflaredPath`/`cloudflaredSha256`/`named.originPort` deprecated; authMode `access`/`oauth` |
| Local MCP | `codemcp.localHttp.enabled` (machine scope, off mặc định, không socket/token/descriptor) |
| Runtimes/downloads | `codemcp.eval.bun.enabled`, `.releaseChannel`, `.version`; `codemcp.eval.python.enabled`, `.interpreter`; `codemcp.assets.autoDownload`, `.updateCheckIntervalHours` |
| Browser | `codemcp.browser.privateMode`, `codemcp.browser.allowPrivateNetwork` |

**Control Center → Settings** sửa mọi setting active ở **user level** (không workspace level), report lỗi khi workspace override; các field Named Tunnel sửa trong tab trình sửa riêng. Ba key deprecated read-only có lý do. **CodeMCP: Open Settings** vẫn mở Settings UI của editor.

## Tool approvals

Trang approval có theme/CSP mở **trực tiếp trong active UI window** (Remote WSL/SSH/container vẫn mở editor **local**). Mỗi window xếp hàng từng trang; không có notification/Quick Pick trước; request mới không thay request đang hiển thị. Chỉ mode `ask` tạo prompt; auto/deny **không mở UI**. Control Center có thể bắt đầu flow nhưng **không tự approve**. Pending/recent decisions trong Work → Tools & data → Activity & Approvals; OAuth consent là flow riêng.

**Hiển thị toàn bộ subject** sẽ thực thi, không chỉ summary: command + shell thực + cwd (`run_command`, `process_start`, `test_run`, `experiment_prepare`), toàn content mới `write_file`, edits `edit_file`/`edit_lines`, patch `experiment_run`, code eval + runtime Python/Bun. Gateway gửi SHA-256, extension kiểm tra. Subject **>256 KiB**, hiển thị không đủ, proposal/plan stale → **Deny**, không offer Allow. Sau click Allow, host đọc lại subject và deny nếu đã thay.

**Open in Editor / Open Diff:** nút trên trang mở content **read-only** trong editor pane bên phải, language phù hợp code/shell/file extension, fallback plain text. Edit proposal có diff riêng cho từng file before/after chính xác. Document ở RAM dưới URI opaque `codemcp-approval:` không chứa dữ liệu, bị xóa/tab đóng khi request settle/expire/deactivate. Đóng preview không quyết định; đóng approval page **Deny**.

Với `edit_apply`/`git_commit_apply`, proposal/plan nằm ở workspace host chứ không ở gateway; UI hỏi host qua `inspect.subject` chỉ owner, tái kiểm tra repo/file và hiển thị groups/diffs hiện tại, thêm dòng `STALE` nếu thay đổi.

## Quy ước tương tác

- **Confirmation dùng hộp thoại modal.** Restart, Cancel subagent run, Close browser, Import/Adopt memory, Copy connection, Quick/Named Tunnel warning… dùng `confirmPick`. Title đặt câu hỏi, detail nói rõ điều làm và không làm, hai nút là Cancel và nút xác nhận duy nhất; Escape/Cancel không làm gì. Khi hành động bắt đầu từ trang Control Center, hộp thoại mở ngay trên trang (Radix alert dialog phủ lên trang, và dialog có ô nhập cho giá trị gõ vào); từ Command Palette hoặc status bar thì là modal của editor. Cancel được focus trước và bấm ra ngoài không bao giờ đồng ý. Câu hỏi nhiều đáp án, ví dụ chọn workspace, là hộp thoại lựa chọn riêng trên trang: mỗi dòng radio chiếm cả chiều ngang, có tiêu đề và mô tả, chọn chưa có tác dụng cho đến khi bấm **Apply**; từ Command Palette thì là Quick Pick (`choosePick`), Cancel đứng cuối.
- **Approval quyết định ở themed page** có full subject, diffs, plan groups, đánh dấu STALE; không quyết định trong Quick Pick hoặc notification.
- **Notification chỉ báo kết quả**, không dùng đặt câu hỏi.
- **Input Box chỉ thu text** (memory, token), giải thích đích dữ liệu.
- Test fail nếu source chứa `{modal:true}`.

## Accessibility và theme

Sidebar và các trang dùng chung bộ màu CodeMCP (light/dark; high contrast lấy màu theme của editor). Control Center dùng variables của VS Code và icon Lucide, button/link thật, mỗi page một `h1`, landmarks `header/nav/main`, `aria-current` trên nav, `aria-pressed` trên filter, live region cho notice, focus đến heading sau navigation, focus ring rõ. State luôn có **chữ và icon**, không chỉ dựa màu.

Được kiểm tra bằng screenshot cửa sổ thật trên dark/light và hai theme high-contrast, scripted keyboard/landmark audit tại `integration-tests/visual`; **chưa chạy screen reader thật**.

## Command Palette

Các lệnh chính được liệt kê trong [tham khảo cấu hình](../reference/configuration.md#lệnh). Danh sách đầy đủ nằm trong Command Palette khi gõ `CodeMCP:`.