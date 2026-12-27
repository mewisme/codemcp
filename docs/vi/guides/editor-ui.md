# Giao diện CodeMCP trong VS Code

**Ngôn ngữ:** [English](../../guides/editor-ui.md) · **Tiếng Việt**.

CodeMCP được thao tác từ chính editor: **một Sidebar view**, **Control Center** (tab trong editor), Quick Picks/confirmation, status bar và Settings. Không có CLI/TUI/admin website riêng. Threat model của form Control Center ở [Security](../concepts/security.md).

**Chat task luôn do người dùng thao tác:** CodeMCP không tự gửi message vào ChatGPT Web theo đường chat task thông thường. Bạn mở chat, tự gửi prompt và dán reply, mọi màn hình ghi rõ điều này; chỉ **managed agent** riêng có opt-in mới tự động.

Mục trên status bar hiện biểu tượng CodeMCP, kèm spinner, cảnh báo hoặc lỗi khi có việc cần chú ý; bấm vào để mở Control
Center. Ở sidebar, dòng Authentication nêu các phương thức đang bật (ví dụ "OAuth + Bearer") và approval đang chờ.

## Sidebar (Activity Bar → CodeMCP)

Một view do CodeMCP tự vẽ, theo theme của editor. Header có nút mở Control Center; menu gồm Refresh, Show operations,
Choose workspace, Set permission mode, Stop eligible & deactivate (khi cửa sổ này giữ workspace), Copy diagnostics,
Settings và About.

| Phần | Hiển thị | Hành động |
| --- | --- | --- |
| **Workspace** | workspace và có đang active tại đây không; gateway, authentication, managed agents (khi đã có báo cáo), permission mode, operation đang chạy hoặc approval đang chờ | **Activate here** / **Reconcile** là nút khi đó là bước tiếp theo; Deactivate là icon; menu từng dòng: Choose workspace, bật/tắt Local MCP HTTP, Copy connection, Restart gateway, OAuth review/clients/URL, Show managed agents, đổi mode |
| **Chat Tasks** | task chia nhóm *Cần bạn*, *Đang chạy*, *Gần đây*: mục đích, trạng thái, provider, attempt. Chưa có task: một dòng ngắn và nút trợ giúp | bước tiếp theo cạnh trạng thái (Open chat, Paste reply, Sign in, Start again, Show reply); menu thêm Copy prompt, Cancel… |
| **Accounts** | trạng thái đăng nhập ChatGPT Web, Gemini Web và trình duyệt | Sign in, Done signing in, Check sign-in cạnh trạng thái; menu: Sign in again, Disconnect, Forget sign-in data…, Test browser, Close all sessions |

Menu của dòng hiện khi hover hoặc focus bằng bàn phím (luôn hiện khi không có hover) và mở được bằng chuột phải. Bấm vào
dòng **chỉ mở trang Control Center tương ứng**; không dòng nào tự restart, cancel, disconnect, forget, sign in hay delete.

## Control Center (`CodeMCP: Open Control Center` hoặc status bar)

Mỗi window có một tab Control Center; mở lại thì hiển thị tab cũ. Reload window/chuyển tab rồi quay lại sẽ giữ section và **draft chưa lưu không phải secret**; secret đã nhập không được giữ. Navigation có ba nhóm:

- Một header gồm workspace (bấm để chọn cửa sổ), **Overview**, các menu **Work** (Operations, Agents, Plans, Tools & data), **Access** (Connections, Authentication, Permissions), **Integrations** (Agent backends, Browser, Telegram), **System** (Runtimes & assets, Diagnostics, Settings, What's new, About), nút tìm kiếm và trạng thái gateway.
- **Find a page** tìm mọi trang và mục; phím mũi tên di chuyển, Enter mở, Escape đóng.

Trang rộng từ 640 đến 1440 px và căn giữa; editor hẹp hơn thì trang cuộn ngang (hộp thoại, sidebar, trang approval và trình xem trực tiếp dùng đúng bề rộng thật). Khi nhãn dịch không đủ chỗ, menu thành nút **Pages**. Danh sách có chi tiết giữ hai cột chỉnh được khi đủ chỗ; với trang hẹp hơn 860 px, chi tiết mở ngay dưới dòng đã chọn (mỗi lần một dòng, thu gọn được). Quy ước: *CodeMCP* là extension và runtime; *MCP client* là caller; *backend* là nơi một managed agent chạy; *account* là phần đăng nhập của một backend web (ChatGPT Web, Gemini Web); *chat task* là luồng người dùng thao tác; *browser* là runtime adapter.

| Trang | Hiển thị | Hành động |
| --- | --- | --- |
| **Overview** | Bước tiếp theo, việc đang chạy (operation và chat task), quyền truy cập workspace (permission mode, kết nối) và môi trường (runtimes, trình duyệt) | Review tasks, All operations, Workspace actions (activate, deactivate, chọn workspace) |
| **Operations** | Bảng mọi tài nguyên: tool call/process/test/debug/browser/chat task/eval kernel/cell/download; caller, ingress, state, duration, Stop requested/confirmed; filter type/state; Deactivate blockers; approval metadata; execution log mới kèm size/age | Stop… từng row (disabled có lý do), Open log, Stop eligible & Deactivate…, Clean completed terminals, Clear logs theo workspace/toàn bộ, Reconcile unknown |
| **Permissions** | Năm permission mode dạng radio; chi tiết từng mode nói nó cho phép gì theo category, mode đang dùng được đánh dấu tách khỏi mode bạn chỉ đang xem; những thứ mode không thay đổi | **Switch to** một mode (Full Control hỏi confirm), Reset to Ask for Approval |
| **Chat Tasks** | Hướng dẫn thao tác thủ công, filter All/Needs you/In progress/Blocked or failed/Finished, chi tiết provider/mode/attempt/parent/reply đã lưu chưa (không hiện text), bốn bước thực hiện | Open chat, Copy prompt, Paste reply, Sign in, Cancel…, Start again…, Show reply mở text untrusted |
| **Managed Agents** | Cây agent và, với agent được chọn, backend và route hiện tại, lịch sử failover, usage, attempt, progress/journal/canonical result; last visible reply của trang chat ở khu vực riêng mặc định collapsed; bảng readiness theo từng backend, có liên kết tới trang Agent backends | Cancel agent, Copy result, Open in Operations, Open Agent backends |
| **Agent backends** | Nơi managed agent được phép chạy, và chỉ vậy: trong các tab **Backends**, **Routing**, **Model endpoints** và **Account settings**: mỗi backend một dòng (ChatGPT Web, Gemini Web, Model API) mở ra tại chỗ với state, capacity và scope limit, cùng **account** của backend web (trạng thái đăng nhập, lần verify gần nhất, và với ChatGPT là privacy mode của chat); các readiness check; failover order; cách agent được xếp chỗ (agents at once, helper agents, fallback cho backend được chỉ định, guard cho session chưa claim); paths agents may never touch; model endpoint cùng tài khoản và model; model mặc định theo loại công việc; budget mỗi agent ([hướng dẫn](agent-backends.md)) | Enable, Disable, Check readiness, Sign in, Done signing in, Check sign-in, Disconnect, Forget sign-in data, Set scope limit, Set budget, Move up/down, Set agents at once, Set helper agents, Deny a path, Add/Edit/Test/Remove endpoint, Find models, Add a model, Add an account, Set key, Set models, Set default effort |
| **Browser** | trung tâm Camoufox với bốn tab: **Overview** (trạng thái thật của chương trình, số liệu), **Profiles** (hồ sơ của công cụ, ai được dùng, chế độ; hồ sơ của backend tác nhân chỉ để xem), **Sessions** (chủ sở hữu, chế độ, thẻ, chế độ xem trực tiếp) và **Settings** (trình duyệt, chế độ phiên riêng tư, giới hạn); xem [Browser tools](browser.md) | Tạo / xóa hồ sơ, Cấp / thu hồi quyền, Đổi chế độ, Mở chế độ xem, Đóng phiên hoặc thẻ, Khởi động lại ở chế độ còn lại, Dùng Camoufox, Test |
| **Connections** | Local MCP, OpenAI, Cloudflare Named, Cloudflare Quick và trạng thái thực, giống trên Overview, sidebar, Diagnostics và bảng Activity; mỗi kết nối mở trang riêng | Copy URL, Test connection, Reconnect, Start/Stop tunnel, Set token / Update / Delete (Named), Copy connection (hỏi trước) |
| **Authentication** | Ai được truy cập CodeMCP, tách khỏi transport, theo tab: **Sign-in**, **Bearer tokens**, **Requests**, **Authorized clients**, **Client IDs**, **Connection settings**, **Diagnostics** ([bearer token](../connections/local-http.md#bearer-token)) | Đổi xác thực và phương thức, Copy MCP URL, Run discovery check, Review pending, Revoke, Set HTTPS URL, tạo / sửa / thu hồi / xóa token |
| **Runtimes & Assets** | Bun channel/release/size/digest/progress/offline/rate limit, Python version/source (không path), grammar, kernels (không code/owner), downloads, reasons unavailable và Settings | Retry, Reinstall…, Clean up…, Cancel download, Stop/Reset kernel |
| **Settings** | Tất cả `codemcp.*` active trong trang search được, grouped; hiển thị default, nguồn giá trị, tác động khi Save; ba deprecated settings read-only | Save, Cancel, Reset to default |
| **Diagnostics** | Mỗi check và state (tunnel được đếm theo trạng thái, ví dụ "2 active · 1 off"; dịch vụ tùy chọn tách khỏi dịch vụ chính), fallback dự kiến, version/protocol, địa chỉ bind loopback, tool count và recent requests | Copy diagnostics, Refresh, Settings, Restart gateway |
| **Tools & Data** | Activity & Approvals (live call input/output/changes/timeline, filter, capture/export/clear), Reviews & Experiments, Changes (author/evidence/unsaved/untracked/commit draft own/other/review/unattributed), Tính năng đang chạy (Connections, Authentication, Tools, Capabilities, Agents, Operations với nguồn và lý do unavailable), Skills, Memory | Manage memory, Open live log, Diff HEAD ↔ working tree |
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
- Sign-in chỉ **Connected** trong thời hạn kết quả check của chính tab user; cũ hơn là **Sign-in needs checking**; chưa check là **Not connected** hoặc **Not verified**.
- Chat web unattended bị điều khoản provider hạn chế, người dùng tự đăng nhập ([Provider terms](../concepts/provider-terms.md)).
- Nhãn ngắn; text dài nằm trong tooltip/detail. Prompt/provider error/message từ bên ngoài được flatten, giới hạn và mask paths/URL queries/token pattern trước khi hiển thị.

## Refresh và chi phí

Dữ liệu (agent, account, browser, gateway, audit, review, skill, memory) chỉ fetch khi view/trang sử dụng đang **visible**, cadence riêng (agent **3 giây**, nhóm khác **5–15 giây**). Chỉ nhận **câu trả lời mới nhất** từ gateway còn attach. View redraw **khi dữ liệu hiển thị thay đổi** để giữ selection/expansion/focus.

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

Phần còn lại vẫn nằm trên trang: Connections → **OpenAI** (bật, tunnel ID) và **Local MCP**, **Browser**, kiểm tra đăng nhập
account trong Agent backends, connector name và số agent chạy cùng lúc, và **Settings** (mọi `codemcp.*` setting, tìm kiếm
được). Ở tab **Cloudflare Named**, công tắc bật/tắt vẫn tại chỗ còn **Sửa** mở trình sửa; Settings hiện cùng công tắc và một
dòng tóm tắt, tìm theo tên field sẽ dẫn tới đó.

Host mô tả form từ `src/ui/forms/registry.ts`; page render text nodes và chỉ trả field IDs được host cho phép.

- **Draft:** gõ chưa Save thì không ghi setting. Field modified có nhãn **(edited)**; refresh từ gateway/`settings.json` chỉ cập nhật field chưa sửa, không ghi đè con trỏ/focus/caret, đợi IME composition. **Save** gửi field đã đổi, báo Saved **chỉ sau write + read back**. **Cancel** bỏ draft, **Reset to default** cho từng field, Enter trong text field dùng để Save.
- **Concurrent edits:** thay đổi từ window/`settings.json` khác làm field báo **Use the new value** / **Keep mine**; Save từ chối ghi đè trừ lựa chọn **Save only fields that did not change elsewhere**.
- **Secrets** (OpenAI API key, Named Tunnel token, Telegram bot token) không phải field: trang chỉ cho biết đã lưu hay chưa và hỏi giá trị mới bằng hộp thoại che nội dung; xóa thì hỏi trước. Lệnh **Cloudflare: Set Named Tunnel Token** và **OpenAI Tunnel: Set ID and API Key** dùng cùng hộp thoại đó (lệnh OpenAI hỏi luôn tunnel ID nếu chưa có).
- **Hỏi trước:** bật Named, cho phép duyệt mạng private, xóa secret; hộp xác nhận có Cancel mặc định.
- **Không atomic trên nhiều store:** secret và settings khác store; công tắc `enabled` ghi sau cùng, dừng tại lỗi đầu và báo field đã thành công/thất bại.
- **Không dùng form:** permission mode, managed agent enable/disable, Quick Tunnel, copy connection/token, revoke grants, OS file picker.

## Kết nối OAuth (MCP clients)

OAuth là ingress riêng với HTTPS origin, không đồng nhất với tunnel. Dùng **Control Center → Authentication** để bật và duyệt client. Server flow trong [OAuth](../connections/oauth.md). Nếu CodeMCP có Named Tunnel authMode OAuth nó sẽ chọn hostname Named; nếu không có, dùng Quick Tunnel phục vụ OAuth. Khi tự đặt URL, bạn phải tự route proxy/tunnel phù hợp.

Tab **Sign-in** chứa **Require authentication**, công tắc **OAuth** và **Bearer token** cùng những gì mỗi kết nối chấp nhận; **Requests** và **Authorized clients** chứa các kết nối; **Connection settings** chứa HTTPS URL và tunnel; **Diagnostics** chứa các kiểm tra discovery. Chi tiết và hành động OAuth chỉ hiện khi OAuth đang bật. Trang tách **discovery** (CodeMCP tự test metadata/endpoints) và **client authorization** (client thật sign-in + được duyệt). Trước khi có client đã duyệt, hiển thị **Discovery checks passed · Client authorization not verified** khi self-test pass. Error gateway như `invalid_client` giữ đúng tên.

- **Status:** Ready, Not configured, Needs an HTTPS URL, Off, Starting, Unreachable, Awaiting approval, Error, Unknown. Ready chỉ khi gateway `ready` và self-test gần nhất (nếu có) pass.
- **Công tắc xác thực:** **OAuth** và **Bearer token** độc lập; **Save changes** cho biết sẽ thay đổi gì, gồm các phiên bị ngắt, và hỏi trước ([chi tiết](../connections/oauth.md#phương-thức-xác-thực)). Tắt **Require authentication** bị từ chối khi OAuth/tunnel đang cấu hình, chỉ tồn tại tới khi gateway restart và có banner trên trang/sidebar.
- **Buttons** (khi OAuth bật): Copy MCP URL (chỉ hiện khi Ready/awaiting approval, nếu không thì nêu lý do; chỉ copy URL công khai); Run discovery check (Passed/Failed, không JSON thô, không chứng minh client sign-in); Review pending connection. **Use my own HTTPS URL/Change URL** nằm ở Connection settings (Input Box, chỉ HTTPS origin, để trống trả quyền tự chọn Named/Quick cho CodeMCP). Đổi issuer cảnh báo **tất cả grant cũ ngừng hoạt động**.
- **Advanced:** local port, scopes offered, dev origin, diagnostics; **Troubleshooting:** URL mismatch, metadata unreachable, DCR/PKCE không hỗ trợ, auth bị từ chối, refresh token expired.
- **Authorized clients:** tên + mức xác minh, scopes (**Execute** và **Control** high risk), connected/last used/expires/workspace/status. Client của workspace khác báo `Denied: approved for another workspace`. **DataTable 20 client/trang**, Previous/Next; **Revoke all** nằm trên bảng, **Revoke** chỉ cho client active, **Delete** chỉ cho grant đã thu hồi và đều cần xác nhận. Client revoked/expired phải kết nối lại và được duyệt lại.

**OAuth consent:** window giữ active workspace tự mở webview có theme `<client> wants to connect to this workspace`; không toast trước. Trang CSP/nonce nghiêm, text-only, một quyết định duy nhất từ đúng trang, Escape/đóng/expired/đổi workspace đều deny. Hiển thị tên client và cách xác minh (Verified document at host, Unverified dynamic registration, Known client), ID, **redirect URL/host** (loopback redirect cảnh báo app local nhận response), checkbox scope requested/allowed (**Control unchecked mặc định**, chỉ grant scope vừa requested vừa allowed và user tick), workspace, countdown, cảnh báo đây là cấp quyền MCP **không phải đăng nhập website**. Focus mặc định **Deny**. Nếu không mở được page, deny và thông báo lỗi, **không Quick Pick fallback**. Yêu cầu đồng thời xếp hàng một tab, **Review Pending OAuth Connection** đưa trang về trước. Decision token nằm trong extension host, không xuất hiện trong page/message/setting/log.

## Managed agents

Managed agent tự làm việc, không có người ngồi trước bàn phím, trên backend bạn bật ở trang **Agent backends** ([hướng dẫn](agent-backends.md)): một chat thật trong tab trình duyệt được quản lý (ChatGPT Web hoặc Gemini Web) do script gõ vào, model gọi CodeMCP qua connector của bạn, hoặc một model API mà CodeMCP tự gọi. Nó **khác interactive chat task**. Mọi backend off mặc định; nhãn UI luôn **managed (autonomous)**, link Chat Tasks riêng (người dùng tự gửi/dán).

**Control Center → Managed Agents:**

- **Backends:** bảng mọi backend với state và liên kết tới **Agent backends**, nơi thẻ của mỗi web backend chứa account (sign in, check), connector name và các thiết lập khác, và nơi bật/tắt backend. Checklist, câu hỏi điều khoản và connector name là theo từng backend ở đó, không phải ở đây; CodeMCP không bao giờ đăng nhập hộ và không đọc hay hiển thị secret.
- **Agent backends:** bật một backend ở trang Agent backends hỏi cùng câu hỏi (rủi ro điều khoản, **Cancel** là mặc định và **I understand, enable**) với ba backend web; backend `model-api` không cần xác nhận.
- **Agents:** cây parent/subagents, state text/icon, ý nghĩa, attempt/turn, response cuối, retry reason, claimedVia. States: Queued, Starting, Working, Finishing, Idle, Recovering stopping old attempt / waiting to retry, Completed, Partly done, Blocked, Cancelled, Failed, Interrupted, Outcome unknown. **Không dùng “Needs your action”** cho managed agent.
- **Details:** backend và route hiện tại (với agent model API: endpoint, tài khoản, model, effort), lịch sử failover của các attempt, usage (request, token, tool call, thời gian; không có giá tiền), progress bounded, checkpoint, journal/events. Canonical **result** có status/summary/full plain text và nhãn **Reported by the child agent through agent_complete. CodeMCP has not verified it**. Khu vực riêng **Last visible ChatGPT reply (untrusted, not the result)** mặc định collapsed, chỉ diagnostic. Không render markup; control/Bidi char hiển thị `⟦U+XXXX⟧`, renderer chỉ set text. **Cancel agent…** chỉ khi agent chưa xong; **Copy result** chỉ khi result có (không copy page reply); **Open in Operations**.
- **Cancel trung thực:** chỉ hiển thị `Cancelled: CodeMCP confirmed the agent ended` khi gateway báo confirmed cancelled. `fencing` = vẫn đang đóng chat tab, chưa xác nhận; `unknown` = outcome unknown. Không nói stopped nếu không biết.

**Approval:** khởi động agent unattended hỏi trước như mọi `agent_spawn`, và câu hỏi ghi **AUTONOMOUS**, backend, scope, các hạn chế của agent, danh sách failover và toàn bộ task (task dài hơn 4000 ký tự bị từ chối); không bao giờ được session grant bao phủ. **Approval từ managed child:** hiển thị như approval thông thường nhưng thêm block **Managed agent** với agent ID (`magent-...`), attempt, task, claimedVia và scopes từ gateway; nếu gateway không trả metadata thì ghi unknown. Nội dung escape, quy tắc duyệt không thay đổi.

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
| MCP & Security | `codemcp.approvals.timeoutSeconds` (áp dụng khi gateway restart), `codemcp.approvals.notifyWhenUnfocused` |
| Tunnels | `codemcp.openai.*`, `codemcp.cloudflare.*`; secret không phải settings; `cloudflaredPath`/`cloudflaredSha256`/`named.originPort` deprecated; authMode `access`/`oauth` |
| Local MCP | `codemcp.localHttp.enabled` (machine scope, off mặc định, không socket/token/descriptor) |
| Runtimes/downloads | `codemcp.eval.bun.enabled`, `.releaseChannel`, `.version`; `codemcp.eval.python.enabled`, `.interpreter`; `codemcp.assets.autoDownload`, `.updateCheckIntervalHours` |
| Browser/accounts | `codemcp.browser.privateMode`, `codemcp.browser.agentMode`, `codemcp.browser.allowPrivateNetwork`, `codemcp.providers.verifyInContext` |

**Control Center → Settings** sửa 36 setting active ở **user level** (không workspace level), report lỗi khi workspace override; các field Named Tunnel sửa trong tab trình sửa riêng. Ba key deprecated read-only có lý do. **CodeMCP: Open Settings** vẫn mở Settings UI của editor.

## Tool approvals

Trang approval có theme/CSP mở **trực tiếp trong active UI window** (Remote WSL/SSH/container vẫn mở editor **local**). Mỗi window xếp hàng từng trang; không có notification/Quick Pick trước; request mới không thay request đang hiển thị. Chỉ mode `ask` tạo prompt; auto/deny **không mở UI**. Control Center có thể bắt đầu flow nhưng **không tự approve**. Pending/recent decisions trong Work → Tools & data → Activity & Approvals; OAuth consent là flow riêng.

**Hiển thị toàn bộ subject** sẽ thực thi, không chỉ summary: command + shell thực + cwd (`run_command`, `process_start`, `test_run`, `experiment_prepare`), toàn content mới `write_file`, edits `edit_file`/`edit_lines`, patch `experiment_run`, code eval + runtime Python/Bun. Gateway gửi SHA-256, extension kiểm tra. Subject **>256 KiB**, hiển thị không đủ, proposal/plan stale → **Deny**, không offer Allow. Sau click Allow, host đọc lại subject và deny nếu đã thay.

**Open in Editor / Open Diff:** nút trên trang mở content **read-only** trong editor pane bên phải, language phù hợp code/shell/file extension, fallback plain text. Edit proposal có diff riêng cho từng file before/after chính xác. Document ở RAM dưới URI opaque `codemcp-approval:` không chứa dữ liệu, bị xóa/tab đóng khi request settle/expire/deactivate. Đóng preview không quyết định; đóng approval page **Deny**.

Với `edit_apply`/`git_commit_apply`, proposal/plan nằm ở workspace host chứ không ở gateway; UI hỏi host qua `inspect.subject` chỉ owner, tái kiểm tra repo/file và hiển thị groups/diffs hiện tại, thêm dòng `STALE` nếu thay đổi.

## Quy ước tương tác

- **Confirmation dùng hộp thoại modal.** Restart, Disconnect, Forget sign-in, Open sign-in tab, Cancel chat task, Close browser, Import/Adopt memory, Copy connection, Quick/Named Tunnel warning… dùng `confirmPick`. Title đặt câu hỏi, detail nói rõ điều làm và không làm, hai nút là Cancel và nút xác nhận duy nhất; Escape/Cancel không làm gì. Khi hành động bắt đầu từ trang Control Center, hộp thoại mở ngay trên trang (Radix alert dialog phủ lên trang, và dialog có ô nhập cho giá trị gõ vào); từ Command Palette hoặc status bar thì là modal của editor. Cancel được focus trước và bấm ra ngoài không bao giờ đồng ý. Câu hỏi nhiều đáp án, ví dụ chọn workspace, là hộp thoại lựa chọn riêng trên trang: mỗi dòng radio chiếm cả chiều ngang, có tiêu đề và mô tả, chọn chưa có tác dụng cho đến khi bấm **Apply**; từ Command Palette thì là Quick Pick (`choosePick`), Cancel đứng cuối.
- **Approval quyết định ở themed page** có full subject, diffs, plan groups, đánh dấu STALE; không quyết định trong Quick Pick hoặc notification.
- **Notification chỉ báo kết quả**, không dùng đặt câu hỏi.
- **Input Box chỉ thu text** (memory, pasted reply, token), giải thích đích dữ liệu.
- Test fail nếu source chứa `{modal:true}`.

## Accessibility và theme

Sidebar và các trang dùng chung bộ màu CodeMCP (light/dark; high contrast lấy màu theme của editor). Control Center dùng variables của VS Code và icon Lucide, button/link thật, mỗi page một `h1`, landmarks `header/nav/main`, `aria-current` trên nav, `aria-pressed` trên filter, live region cho notice, focus đến heading sau navigation, focus ring rõ. State luôn có **chữ và icon**, không chỉ dựa màu.

Được kiểm tra bằng screenshot cửa sổ thật trên dark/light và hai theme high-contrast, scripted keyboard/landmark audit tại `integration-tests/visual`; **chưa chạy screen reader thật**.

## Command Palette

Toàn bộ command liệt kê trong [Configuration reference](../reference/configuration.md). Command tác vụ/account dùng từ Command Palette; khi chưa chọn row, CodeMCP tự chọn nếu chỉ có một task phù hợp, hoặc hỏi người dùng chọn.