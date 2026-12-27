# Agent backends

**Ngôn ngữ:** [English](../../guides/agent-backends.md) · **Tiếng Việt**.

![Tab Backends của trang Agent backends: các backend chat trên trình duyệt và model API, tài khoản và trạng thái sẵn sàng](../../images/agent-backends-dark.png)

Trang **Agent backends** của [Control Center](editor-ui.md) (Integrations → Agent backends) là nơi chủ sở hữu quyết định **managed agent chạy ở đâu**. Managed agent là agent tự động mà MCP client khởi động bằng `agent_spawn {automation:"unattended"}` (xem [Chat tasks và managed agents](chat-tasks-and-managed-agents.md)); trang này không khởi động agent, nó chuẩn bị những nơi agent được phép chạy.

**Mọi backend đều tùy chọn và mặc định tắt. Khi không bật backend nào, phần còn lại của CodeMCP chạy như trước và managed agent đơn giản là không khởi động được.** Không có gì trên trang gửi prompt tới model: **Check readiness** chỉ đọc trang hoặc endpoint và không gửi gì; mở trang cũng không khởi động trình duyệt, đăng nhập hay request mạng nào.

![Cùng trang đó ở giao diện sáng](../../images/agent-backends-light.png)

## Các backend

| Backend | Chạy agent trong | Cần |
| --- | --- | --- |
| `chatgpt-web` | Temporary Chat của ChatGPT trong tab trình duyệt được quản lý, qua connector ChatGPT của bạn | bạn đã đăng nhập, connector của bạn, xác nhận rủi ro điều khoản |
| `gemini-web` | chat Gemini trong tab được quản lý, qua connector Gemini của bạn (chỉ đọc) | như trên |
| `model-api` | chính gateway, gọi các **model endpoint** bạn thêm (OpenAI Chat Completions, OpenAI Responses, Anthropic Messages) | ít nhất một endpoint có tài khoản dùng được |

Ba backend web tự động hóa một trang chat consumer. Điều khoản của nhà cung cấp cấm hoặc hạn chế điều đó (xem [điều khoản nhà cung cấp](../concepts/provider-terms.md)); đó là **quyết định và rủi ro của bạn**, nó có thể ngừng hoạt động bất cứ khi nào site đổi, và nó tắt cho tới khi bạn bật và xác nhận. Backend `model-api` dùng API của nhà cung cấp, cách được hỗ trợ, và không cần xác nhận; cái giá là task và mọi thứ agent đọc được gửi tới host của endpoint.

## Trang hiển thị gì

Trang có bốn tab. **Backends** liệt kê mỗi backend một dòng; mở dòng để thấy thẻ, tài khoản và danh sách readiness của nó.
**Routing** chứa model cho từng loại công việc, failover order, cách xếp agent và các đường dẫn bị cấm.
**Model endpoints** chứa endpoint của `model-api`, còn **Account settings** chứa thiết lập đăng nhập và quyền riêng tư.

| Mục | Hiển thị | Hành động |
| --- | --- | --- |
| Backends | mỗi backend một dòng và thẻ: trạng thái (**Not enabled**, **Not ready**, **Ready**), số đang chạy trên capacity, agent đang xếp hàng, **scope limit** (nhiều nhất agent trên đó được cấp, không bao giờ `control`), mức điều khoản và lần kiểm tra gần nhất | Enable / Disable, Check readiness, Set scope limit, Set budget (`model-api`) |
| Account (trên thẻ của backend web) | phần đăng nhập của backend đó: **Connected**, **Not connected**..., lần verify gần nhất và, với ChatGPT Web, privacy mode mà chat của nó dùng | Sign in, Done signing in, Check sign-in, Disconnect, Forget sign-in data… |
| Bảng readiness | kết quả gần nhất của từng check: `enabled`, `storage`, `browser`, `signedIn`, `connector` của backend web; tài khoản của `model-api` | không |
| Failover order | thứ tự các backend được thử và trạng thái của từng cái | Move up, Move down (backend chưa có trong thứ tự sẽ được thêm vào cuối trước) |
| How agents are placed | **Agents running at once** (1–4), **Helper agents** (chế độ gợi ý của `agent_fanout`: Automatic, Conservative, Aggressive, Off), **Agents that name a backend may fall back**, **Guard unclaimed sessions** | Set agents at once, Set helper agents, bật/tắt từng mục |
| Paths agents may never touch | danh sách mẫu kiểu gitignore của chủ sở hữu (ví dụ `secrets/**`, `**/*.pem`) mà không agent nào được đọc hay ghi, bất kể policy | Deny a path, Stop denying a path |
| Model endpoints | mỗi endpoint: nhà cung cấp, giao thức, địa chỉ, timeout, **tài khoản** (sức khỏe: Healthy, Cooling down, no key), **model** (tìm thấy ở nhà cung cấp hoặc do bạn thêm, kèm context size, câu trả lời lớn nhất và khả năng: tools, images, thinking) | Test, Find models, Add a model, Add an account, Edit, Remove; theo tài khoản: Set key, Remove key, Remove account |
| Default models by kind of work | với công việc `light`, `coding`, `reasoning`, `multimodal`: các model được thử theo thứ tự, và effort mặc định | Tab Routing: trình sửa model (tìm, thứ tự, effort, Lưu định tuyến), Set default effort |
| Budget per agent | mặc định của agent `model-api`: số request tới model, tool call, token, số giây chạy | Set budget |

Xác nhận, ô nhập và lựa chọn được hỏi dưới dạng dialog ngay trên trang khi bạn bắt đầu ở đó, và dưới dạng Quick Pick hoặc Input Box của editor khi bắt đầu từ Command Palette (**CodeMCP: Enable Agent Backend**, **Add Model Endpoint**, ...). Mọi thao tác xóa đều hỏi trước.

### Thứ tự

**Failover order** là danh sách định tuyến của chủ sở hữu. Spawn không có `backend` chạy trên backend đã bật đầu tiên của danh sách mà scope limit bao phủ scope được xin; nếu một attempt thất bại, cùng task có attempt riêng trên backend kế tiếp, mỗi backend một attempt. Prompt có thể đã được nhận thì không bao giờ gửi lại. Spawn có chỉ định backend chỉ chạy trên backend đó, trừ khi **Agents that name a backend may fall back** đang bật. Backend không có trong danh sách thì không bao giờ được chọn tự động (danh sách trống nghĩa là mọi backend, theo thứ tự đăng ký). Capacity đọc trực tiếp, nên tắt backend hay hết key có hiệu lực ngay với agent đang xếp hàng.

Scope limit áp dụng trong thứ tự: spawn xin `write` không được đưa cho `gemini-web` (chỉ đọc) hay cho backend `model-api` có limit là `read`.

### Helper agents

**Helper agents** đặt mức độ `agent_fanout` đề xuất chia việc: Automatic (tối đa số nhỏ hơn giữa capacity và 4, writer trên đường dẫn rời nhau), Conservative (tối đa 2, chỉ đọc và review), Aggressive (toàn bộ capacity) hoặc Off (không gợi ý; mọi tool `agent_*` vẫn dùng được).

### Guard unclaimed sessions

Khi một agent web còn đang kết nối (nó phải gọi `agent_claim` trước), connector có quyền của chính chủ sở hữu. Khi guard bật (mặc định), trong khoảng đó, lời gọi có tác động của session không gắn với agent nào cần bạn duyệt kể cả ở Full Control và Auto. Tắt guard sẽ hỏi trước.

## Thiết lập một model endpoint

Một **profile** là một địa chỉ API cùng các tài khoản và model của nó (gateway và file cấu hình gọi là *endpoint*).
**Provider** là tên, giao thức và địa chỉ dùng lại được để tạo profile; provider không bao giờ giữ key. **Tài khoản** là một
key. Mở **Model endpoints** từ backend Model API (có liên kết quay lại).

Profile, custom gateway, chi tiết model và routing được sửa trong [tab trình sửa biểu mẫu](editor-ui.md#tab-trình-sửa-biểu-mẫu):
không ghi gì cho đến khi bạn bấm nút chính của tab.

1. **Add profile**: chọn provider có sẵn (**OpenRouter**, **OpenAI**, **Anthropic**, **DeepSeek**, **Google Gemini**,
   **Mistral**, **xAI**, **Groq**), một provider bạn đã lưu, hoặc **Custom gateway**. Provider có sẵn cần API key trước khi
   tạo bất cứ thứ gì: key được hỏi trong hộp thoại che nội dung ở bước cuối, hủy thì không để lại gì. Custom gateway có tên, giao thức (**OpenAI-compatible Chat Completions**,
   **OpenAI-compatible Responses** hoặc **Anthropic-compatible Messages**) và địa chỉ gốc như `https://api.example.com/v1`,
   CodeMCP hỏi bạn muốn thêm key rồi tạo hay tạo trước không cần key: chưa có key thì profile **cần key** và chưa tham gia
   định tuyến. Bắt buộc `https` (`http` thường chỉ
   cho địa chỉ của chính máy này); không user name, mật khẩu, query hay fragment; redirect không bao giờ được theo.
2. **Provider đã lưu** (**Manage providers**): custom gateway vẫn còn trong danh sách chọn kể cả khi profile cuối cùng đã bị
   xóa, và sửa hoặc xóa được ở đó. Profile giữ bản sao riêng của provider đã tạo ra nó, nên đổi hay xóa provider không bao
   giờ đổi profile hay chuyển key.
3. **Key** được gõ trong ô ẩn, lưu trong secret storage của editor và chỉ gửi vào bộ nhớ gateway; không bao giờ hiện lại,
   không ghi vào settings, project, log hay view. Gateway restart thì quên và editor gửi lại. Header phụ (tên ở profile, giá
   trị là bí mật) cũng vậy. **Đổi địa chỉ hoặc giao thức của profile** sẽ hỏi trước, xóa key và giá trị header của nó, rồi
   yêu cầu nhập lại cho địa chỉ mới.
4. **Model được tìm tự động** sau khi thêm hoặc thay key, mỗi tài khoản dùng key của chính nó. Trang cho biết key đã lưu
   nhưng chưa gửi, đã gửi, đang tìm model, sẵn sàng hay lỗi, và lần đồng bộ cuối. Danh sách được cache 24 giờ;
   **Refresh models** hỏi lại. Sau lỗi mạng hoặc rate limit danh sách cũ vẫn giữ (đánh dấu đã cũ); sau lỗi key hoặc quyền
   thì bị bỏ. Model không được gửi qua tài khoản không dùng được nó. **Add a model** bằng tay với context window, câu trả
   lời lớn nhất, khả năng (tools, images, thinking) và các mức effort bạn đã kiểm chứng với provider (để trống: chưa rõ;
   `none`: model không nhận effort).
5. **Test the endpoint** kiểm tra địa chỉ và key bằng một request không gửi prompt.
6. **Set models**: mỗi loại công việc (`light`, `coding`, `reasoning`, `multimodal`) có tab routing riêng. Tìm trong
   các model khả dụng, thêm tối đa 8 cặp profile/model, sắp thứ tự bằng nút di chuyển, chọn effort từng cái rồi **Save
   routing**; **Bỏ thay đổi** hủy chỉnh sửa. Làm mới model không lưu gì. Nếu định tuyến đã bị đổi ở nơi khác trong lúc đó thì không ghi gì và tab hiện khác biệt. Danh sách trống nghĩa
   là gateway chọn: model bạn đã định tuyến cho loại việc khác, model thêm bằng tay, rồi model trong danh sách được biết là
   nhận tools. `workload` của spawn chọn danh sách; `model` và `effort` của nó ghi đè.
   **Effort** mặc định là **Auto** và chỉ đưa ra các mức model được biết là có. Effort mặc định chỉ áp dụng cho model nhận
   nó; còn lại provider tự quyết. Mức đã lưu mà model không có, hoặc chưa rõ model có hỗ trợ không, bị gắn cờ để xem lại và
   không được gửi.
7. **Bật backend `model-api`**, check readiness, rồi quyết định **scope limit** (mặc định `read`; nâng lên sẽ hỏi trước) và
   **budget** (số request tới model, tool call, token và thời gian chạy mỗi agent; mặc định 30, 100, 1 000 000 và 20 phút).

Với nhiều tài khoản trên một profile, request đi vào tài khoản khỏe đầu tiên còn chỗ (mỗi tài khoản có giới hạn request đồng
thời riêng, được hỏi cùng tên khi thêm tài khoản). Rate limit đưa tài khoản đó vào cooldown, trang có hiển thị. Thay đổi
cùng một profile từ hai tab hoặc hai cửa sổ được kết hợp nếu không đụng cùng một chỗ; nếu không thì không ghi gì, hãy so
sánh rồi lưu lại. Profile đã bị xóa không được tạo lại. **Remove profile** liệt kê trước các tài khoản, key,
model nhập tay và mục định tuyến bị ảnh hưởng; provider đã lưu được giữ, và secret không xóa được khỏi editor sẽ được liệt
kê kèm nút thử lại.

**Khi nâng cấp.** `endpoints.json`, profile, key và định tuyến sẵn có vẫn được đọc nguyên vẹn. Hai điểm khác: danh sách trống
của một loại công việc giờ để gateway chọn, và mức effort đã lưu nhưng không kiểm chứng được cho model sẽ không còn được gửi.

## Account của một backend web

**Account** là phần đăng nhập của một backend web: ChatGPT Web và Gemini Web mỗi cái có một, hiển thị trên thẻ của backend (backend `model-api` không có account kiểu này; **endpoint** của nó có account và key riêng, ở trên). Việc đăng nhập luôn là của bạn:

- **Sign in** mở trang đăng nhập của nhà cung cấp trong trình duyệt backend dùng; bạn tự nhập thông tin ở đó. CodeMCP không bao giờ gõ thay, không đọc cookie và không giải challenge. Trên trình duyệt Camoufox, cửa sổ hiển thị và phiên đăng nhập được giữ trong profile bền vững riêng của account, các managed attempt sau đó dùng lại. Có sẵn hợp đồng owner-only cho extension về đăng nhập tự động tùy chọn (thông tin đăng nhập chỉ lấy từ secret storage của editor; second factor, passkey hay challenge luôn dừng ở *cần bạn thao tác*), nhưng hiện chưa provider nào cung cấp: [đăng nhập tự động](../development/accounts-auto-login.md).
- **Done signing in** báo cho CodeMCP là bạn đã xong; **Check sign-in** kiểm tra lại sau (chỉ xem composer của trang đã đăng nhập có hiện không: không đọc nội dung trang, cookie hay token; `codemcp.providers.verifyInContext` tắt được việc này).
- **Disconnect** đóng phiên trình duyệt và giữ dữ liệu đăng nhập đã lưu; **Forget sign-in data…** xóa nó (có hỏi trước).
- Account ChatGPT Web còn phục vụ [chat task](chat-tasks-and-managed-agents.md) và có thêm thiết lập privacy mode/chat task; account Gemini Web **chỉ dành cho managed**: không có chat task tương tác và không có privacy mode, chỉ dùng cho backend `gemini-web` tự nguyện bật.

Đăng nhập là bước 3 của mục tiếp theo; Enable và Check readiness không đăng nhập thay bạn.

## Thiết lập backend web

Backend web cần, ở nhà cung cấp bạn dùng:

1. **Connector** của kết nối CodeMCP (OpenAI tunnel, Cloudflare tunnel, OAuth hoặc bearer; xem [kết nối](../connections/overview.md)), được thêm ở nhà cung cấp, và tên của nó nhập vào `connectorName` trong thiết lập backend. Thẻ của mỗi web backend trên trang Agent backends có mục **Connector** với **Set connector name** (mặc định là `CodeMCP` cho `gemini-web`; `chatgpt-web` hỏi khi bạn bật), và mục **More settings** (đã thu gọn) gồm số agent chạy cùng lúc. Request owner-only `managed.configure {backend:"<id>", patch:{connectorName:"..."}}` cũng làm việc đó.
2. **Cho phép tất cả tool của connector đó.** CodeMCP chỉ có một connector cho mọi việc và tự thực thi quyền kiểm soát ở gateway. Khi một managed agent đang chạy, CodeMCP tự bấm nút cho phép của chính nhà cung cấp (nhận ra theo ý nghĩa, trong hộp thoại hoặc trong câu trả lời mới nhất; không bao giờ bấm nút từ chối) mỗi lần nhà cung cấp hỏi duyệt một tool call hoặc bật connector, nên bạn không phải làm. Hộp thoại không nhận ra được sẽ làm agent kẹt và attempt kết thúc `provider_approval_pending`; đặt tool của connector là *Always allow* ở nhà cung cấp để tránh.
3. **Bạn đã đăng nhập** (**account** của backend, ở trên) nhà cung cấp trong Camoufox, ở profile có giao diện của account đó. CodeMCP không bao giờ đăng nhập thay bạn, không đọc cookie và không giải challenge.
4. **Enable** backend: dialog nhắc lại rủi ro điều khoản (*This backend drives ChatGPT in a browser. The provider's terms may not permit automated use. This is your decision and your risk; …*). Cancel là mặc định; **I understand, enable** lưu thời điểm xác nhận.
5. **Check readiness.** Nó mở chat riêng tư trong tab mới và tìm connector của bạn mà không gửi gì (ChatGPT: gõ tên connector và tìm chip connector; Gemini: tìm trong danh sách app `@`), rồi xóa composer (khoảng 30 giây). Bảng cho thấy mỗi check là Passed hoặc Failed kèm lý do.

Lưu ý theo backend:

- **ChatGPT Web.** Dùng Temporary Chat. Connector được tìm bằng `@tên` trong composer.
- **Gemini Web.** Thêm một custom app (MCP) vào tài khoản Gemini; `connectorName` mặc định là `CodeMCP`. Gemini đòi xác nhận thủ công cho mọi thao tác ghi và CodeMCP không bao giờ bấm, nên backend này giới hạn ở `read` và không bao giờ nhận spawn xin nhiều hơn. Tài khoản của bạn có dùng được custom app trong Gemini hay không (adapter ghi nhận: tài khoản cá nhân, 18+, Mỹ, tiếng Anh, bật lịch sử chat) là quyết định của Google; readiness check báo những gì trang hiển thị.

**Gemini Web** đã được kiểm tra trên trang thật đã đăng nhập (ô soạn, danh sách và chip connector `@`, gửi và dừng, các lượt hội thoại, bộ chọn model và mức suy nghĩ, một lượt trọn vẹn). Chưa xác minh: thẻ xác nhận của Google cho thao tác ghi, và một agent chạy trọn vẹn qua connector của bạn. Việc nó chạy được hay không phụ thuộc vào cách bạn tự thiết lập connector ở từng nhà cung cấp; readiness check nói rõ nó thấy và không thấy gì.

### Chọn model và effort

Với backend web, readiness check còn đọc các model và mức reasoning effort mà bộ chọn của tài khoản đang đăng nhập cung cấp (chỉ đọc: không chọn, không gửi gì). `agent_fanout` liệt kê chúng cho từng backend trong `capacity.backends[].catalog`, đánh dấu mục bị khoá, để client chọn theo tác vụ rồi truyền `model` và `effort` cho `agent_spawn`. Bộ chọn trên trang được đặt và đọc lại trước khi gửi prompt; model hoặc effort mà tài khoản không có, hoặc đang bị khoá, bị từ chối kèm danh sách. Danh sách theo ngôn ngữ của tài khoản và theo gói. Spawn có chỉ định model hoặc effort không failover sang backend web khác vì tên thuộc về từng tài khoản.

Subagent hiếm khi cần model mạnh nhất, nên mỗi backend trình duyệt có hai giới hạn của chủ máy (**More settings**, hoặc `managed.configure {backend, patch: {maxModelTier, maxEffort}}`): **Model ceiling** (tier 1 nhỏ, 2 thường ngày, **3 cân bằng, mặc định**, 4 flagship) và **Effort ceiling** (**mặc định `high`**; `extra-high`, `max`, `ultra` chỉ khi bạn nâng lên). Tier lấy từ cách đặt tên của chính site (ChatGPT: Luna 1, Terra 2, Sol 3, Astra và các bản `Pro` 4; Gemini: Hydrogen 2, Neon 3, Carbon 4); model có tên không nói gì về tier thì không bị hạn chế. `agent_fanout` đánh dấu từng mục `allowed` hay không, và spawn vượt giới hạn bị từ chối kèm lý do.

Bộ chọn cung cấp gì tuỳ theo gói (trang trợ giúp của OpenAI và Google, tháng 12/2026; chúng đổi thường xuyên, nên danh sách được đọc từ trang chứ không lưu cứng trong CodeMCP):

| | Free | Trả phí |
| --- | --- | --- |
| ChatGPT | không có bộ chọn model: Luna, cùng nút **Think** cho một câu trả lời lâu hơn | Plus, Pro, Business: có bộ chọn với Sol (và Astra trong Work hoặc Codex); mức Instant, Medium, High, Extra High; Max và Ultra hoặc Pro ở một số model và gói |
| Gemini | chỉ **Auto**, không có mức suy nghĩ | Plus: Auto, Hydrogen. Pro: thêm Neon. Ultra: thêm Carbon. Mức suy nghĩ Low, Medium, High (mặc định Low) |

## Theo dõi agent

Trang [Managed Agents](editor-ui.md#managed-agents) liệt kê agent dạng cây kèm trạng thái, tiến độ, journal và kết quả. Mỗi attempt hiển thị **backend** nó chạy, **route** (với `model-api`: endpoint, tài khoản, model và effort) và **usage** (request, token vào và ra, tool call, thời gian). Không tính giá tiền và không lưu transcript: hội thoại của agent model API chỉ nằm trong bộ nhớ.

## Approval

Spawn managed hỏi bạn như mọi `agent_spawn`, kèm nhiều thông tin hơn: chữ **AUTONOMOUS**, backend, scope hiệu lực, các hạn chế của agent (tool và đường dẫn), danh sách failover, **toàn bộ task** (task dài hơn 4000 ký tự bị từ chối vì không thể hiển thị đầy đủ) và dòng riêng của backend: với `model-api` là các host nhận task và nội dung file, các model theo thứ tự được thử và budget; với backend web là việc một trang chat bị gõ vào. Không bao giờ được session grant bao phủ, và mọi lời gọi có tác động của agent về sau đều hỏi lại, kèm `agentId` và attempt.

## Khắc phục sự cố

| Bạn thấy | Ý nghĩa |
| --- | --- |
| `no enabled managed agent backend can take the requested scopes` | không backend nào đang bật, hoặc không cái nào có scope limit bao phủ thứ spawn xin |
| **Not ready**, `signedIn` Failed | trang trình duyệt đã đăng xuất hoặc đang hiện challenge; tự đăng nhập rồi check lại |
| **Not ready**, `connector` Failed | tên connector trống hoặc trang không hiển thị nó; kiểm tra tên và việc nó đã bật cho chat |
| `provider_approval_pending` | nhà cung cấp đang đợi bạn duyệt một tool call; hãy cho phép các tool của connector |
| `model-api`: *no endpoint has a usable account* | endpoint cần một tài khoản có key; key bị quên khi gateway restart cho tới khi editor gửi lại |
| tài khoản **Cooling down** | nhà cung cấp đã rate limit nó; nó tự trở lại (thời gian chờ theo `Retry-After`, tối đa 5 phút) |
