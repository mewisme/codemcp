# Chat tasks và Managed agents

**Ngôn ngữ:** [English](../../guides/chat-tasks-and-managed-agents.md) · **Tiếng Việt**.

Có **hai tính năng khác nhau** dùng chung các tool `agent_*` và trang này: **chat task** do người dùng thực hiện thủ công và **managed agent** tự động, cần **opt-in**, chạy trên backend mà chủ sở hữu đã bật (một chat web của nhà cung cấp hoặc một model API). Không được đánh đồng hai cơ chế. Cách thiết lập backend nằm ở [Agent backends](agent-backends.md).

## Chat tasks (browser conversation agents)

CodeMCP cho phép MCP client tạo một **chat task**: một hội thoại trong giao diện web của ChatGPT (`chatgpt.com`) hoặc Claude Web (`claude.ai`). Đây **không phải** Claude Code Web, CLI/TUI, `codex exec` hay model API; engine **không khởi động chương trình** cho chat task. Rust engine tại `crates/agents` chạy trên workspace host qua native module, lưu SQLite theo từng workspace identity trong private extension storage, không trong project.

### Chat task có thể và không thể làm gì?

- **Người dùng tự gửi và tự dán reply.** Điều khoản của hai provider cấm điều khiển consumer chat tự động (xem [Provider terms](../concepts/provider-terms.md)). Task ở `needs_user_action` (MCP `input_required`) cho đến khi người dùng mở private chat ở **Chat Tasks**, tự gửi prompt trên web và dán kết quả vào CodeMCP. Chat task không tự nhập prompt/đọc reply.
- **Chat task không bao giờ chạy unattended.** `automation:"unattended"` không biến chat task thành tự động: nó chọn **managed agent** riêng, mô tả bên dưới, trên backend chủ sở hữu đã bật (mặc định tắt; backend web trái điều khoản của nhà cung cấp theo câu chữ hiện tại). Khi backend được yêu cầu đang tắt hoặc chưa sẵn sàng, spawn bị từ chối kèm lý do và không có gì chạy. Interactive task vẫn do người thực hiện và không bao giờ được hiển thị như tự động.
- **Chat reply không có thẩm quyền:** result mang `untrusted:true` và `resultProvenance` gồm source/provider/privacy mode/`authority:none`. Nó không gọi tool, sửa file, commit, approve hoặc truy cập filesystem. Gợi ý từ chat phải qua tool/phê duyệt thông thường.
- **Privacy mode trước tin nhắn đầu:** mở tab cho người dùng; check trạng thái hiển thị (không đọc nội dung) để xác nhận Temporary Chat (ChatGPT) hoặc Incognito (Claude). Chỉ cho **Copy prompt** sau khi xác nhận. Muốn chat thường phải xác nhận lần hai, ghi `chatMode` vào task.
- **User tự đăng nhập:** trang **Providers** cung cấp **Log in**, **Done signing in**, **Check**, **Disconnect**, **Forget** và thời gian verify lần cuối. Trang signed-out → `awaiting_login`. Selector của live site chưa được test thực tế, trạng thái không rõ báo `unknown`.
- **Prompt chỉ rời máy nếu user gửi:** `agent_spawn` cần approval, hiển thị provider và prompt (đầu/cuối với prompt dài). Không đưa secret hoặc mã không có quyền chia sẻ vào prompt.

### Công cụ

| Tool | Category | Approval |
| --- | --- | --- |
| `agent_spawn` (`provider`, `prompt`, `automation`, `outputSchema`, `timeoutMs`, `parentId`, `idempotencyKey`; managed agent thêm `scopes`, `policy`, `model`, `effort`, `workload`, `budget`) | control | Có; hiện provider và prompt, có grant theo provider/session cho chat task, không bao giờ cho managed agent |
| `agent_send` | control | Có; chuẩn bị message mới để user gửi cùng chat |
| `agent_revive` | control | Có mỗi lần; **conversation mới**, không gửi lại prompt cũ |
| `agent_cancel` | control | Không; chỉ ngừng chờ và đóng tab |
| `agent_list`, `agent_get`, `agent_wait` | read | Không |

- `agent_spawn` trả nhanh. `agent_wait` trả khi có reply/kết thúc; nếu đang cần người, trả ngay `waitingForPerson:true`, không giữ MCP call đợi hàng chục phút.
- `outputSchema` JSON Schema: yêu cầu người dùng dán **một JSON value duy nhất**; sai schema làm task fail nhưng vẫn giữ raw text, đúng → `resultJson`.
- Giới hạn: **2 task đồng thời**, 1/provider, 16 queued, một tầng child (`parentId`), mặc định 30 phút/turn, giữ 100 task finished. `idempotencyKey` cho retry spawn trả cùng task.
- Ownership: task thuộc principal đã tạo, principal khác thấy `unknown agent`. Owner trong editor xem/hủy mọi task qua **Chat Tasks** hoặc **CodeMCP: Show Chat Tasks…**.
- `review_assist` sử dụng cơ chế này: user gửi masked diff, dán review result ([Tools](../reference/tools.md)).

### Trạng thái

`queued`, `starting`, `working`, `awaiting_login`, `needs_user_action`, `idle` (đã nhận reply, cho phép follow-up), `completed`, `failed`, `cancelled`, `interrupted`, `provider_blocked`, `uncertain`.

MCP Tasks mapping: `working` cho ba state đầu, `input_required` cho hai state chờ người, `completed` cho idle/completed, `cancelled` tương ứng và `failed` cho các state lỗi khác.

### Quy trình của người dùng trong Chat Tasks

1. **Open private chat** trên task đang chờ: browser mở tab mới, kiểm tra privacy mode; bạn chuyển sang Temporary/Incognito và **Re-check**, hoặc xác nhận dùng chat thường.
2. **Copy prompt**, xác nhận và copy; **bạn tự paste/Send**.
3. **Paste reply** vào CodeMCP; ghi như untrusted text, task thành `idle` hoặc `completed/failed` theo outputSchema; task ended sẽ đóng chat tab.
4. **Start again as a new conversation** nếu interrupted/failed/uncertain.

### MCP Tasks extension `io.modelcontextprotocol/tasks`

Client modern có khai báo extension nhận `CreateTaskResult` (`resultType:"task"`, `taskId` là ID task) từ `agent_spawn` và dùng `tasks/get`/`tasks/update`/`tasks/cancel`. Client không khai báo nhận result thường và dùng `agent_wait/get`. Task method không declare → `-32021`; unknown/foreign → `-32602`. `tasks/get`/`tasks/cancel` không mở prompt, chỉ tới active window. Client polling; chưa triển khai `subscriptions/listen`.

### Vòng đời

Mọi call bind workspace generation. Đổi/xóa lease (đóng window/handoff) → task live bị `interrupted`, tab đóng, không chuyển workspace. Restart extension host khiến queued/starting/working/waiting thành interrupted, **không replay**. Temporary/Incognito chat không resume được sau khi đóng tab; `revive` mở conversation mới. Interruption async: `tasks/get` ngay sau handoff có thể hiển thị state cũ một thời gian ngắn.

### Kiểm thử

Engine states/ownership/attempt fencing/schema/untrusted label/không spawn program; gateway negotiation/approval/routing; HTTP E2E với native engine thật; human flow với UI stub; provider mock page; VS Code host suites 1.147/Stable/Insiders. **Chưa test live provider sites.**

## Managed agents (tự động, opt-in)

**Managed agent** là tính năng **khác** chat task ở trên: nó tự làm việc, không có người ngồi trước bàn phím, trên một **backend** mà chủ sở hữu đã bật. Mọi backend đều tùy chọn và **mặc định tắt**. Khi không bật backend nào, phần còn lại của CodeMCP chạy như trước và `agent_spawn` unattended bị từ chối kèm lý do. CodeMCP không bao giờ khởi động CLI hay chương trình nào cho agent.

### Các backend

| Backend | Cái chạy agent | Trần scope | Điều khoản |
| --- | --- | --- | --- |
| `chatgpt-web` | **Temporary Chat** của ChatGPT trong một tab trình duyệt do CodeMCP quản lý, script nhập vào; model gọi CodeMCP qua connector ChatGPT của chính bạn | `read`, `write`, `execute`, `network` | trái điều khoản OpenAI theo câu chữ hiện tại; opt-in kèm xác nhận |
| `claude-web` | một **chat ẩn danh (incognito)** Claude trong tab được quản lý, qua connector tùy chỉnh của chính bạn | `read`, `write`, `execute`, `network` | trái Consumer Terms của Anthropic theo câu chữ hiện tại; opt-in kèm xác nhận |
| `gemini-web` | một chat Gemini trong tab được quản lý, qua custom app của chính bạn | chỉ `read` | trái điều khoản Google về truy cập tự động; opt-in kèm xác nhận |
| `model-api` | chính CodeMCP, gọi các **model endpoint** do chủ sở hữu cấu hình (OpenAI Chat Completions, OpenAI Responses, Anthropic Messages); vòng lặp agent chạy trong gateway | mặc định `read`; chủ sở hữu có thể nâng, không bao giờ tới `control` | cách được hỗ trợ: không cần xác nhận |

`claude-web` trước đây tên `claude-chat`: input của tool vẫn nhận `claude-chat` như bí danh đã lỗi thời trong một bản phát hành; mọi thứ CodeMCP hiển thị hoặc ghi lại đều là `claude-web`, và phiên đăng nhập đã lưu được giữ nguyên.

Backend được thiết lập trên trang Control Center **Agent backends** ([hướng dẫn](agent-backends.md)): bật từng backend, chạy **Check readiness** (không gửi gì tới model), sắp thứ tự và thêm model endpoint. Cùng các thiết lập đó có dạng request dành riêng cho owner của gateway: `managed.configure`, `managed.check`, cùng `managed.endpoint.*` và `managed.routing.set` cho model endpoint; không cái nào là MCP tool.

Ba backend web nhắc lại điều khoản của nhà cung cấp và cần `acknowledgeTerms: true` khi bật; thời điểm xác nhận được lưu và `enabled` được lưu mà thiếu nó thì không được tin. Xem [điều khoản nhà cung cấp](../concepts/provider-terms.md). Điều khiển trang chat consumer bằng script có thể ngừng hoạt động khi trang đổi, có thể khiến tài khoản bị hạn chế, và là quyết định cũng như rủi ro của bạn. CodeMCP không đăng nhập thay bạn, không giải challenge và không bao giờ bấm nút phê duyệt hay xác nhận của nhà cung cấp.

### Định tuyến và failover

Chủ sở hữu giữ một danh sách backend có thứ tự (`routingOrder`, mục **Failover order** trên trang; backend không có trong danh sách đứng sau theo thứ tự đăng ký). Một `agent_spawn` unattended:

- **không có `provider`** chạy trên backend **đã bật** đầu tiên của danh sách mà trần scope bao phủ `scopes` được yêu cầu (`gemini-web` chỉ đọc được: Google đòi xác nhận thủ công cho thao tác ghi và CodeMCP không bao giờ bấm). Nếu không backend nào nhận được scope, spawn bị từ chối: `no enabled managed agent backend can take the requested scopes`.
- **có `provider`** chỉ chạy trên backend đó, trừ khi chủ sở hữu bật `routingSpillover` ("Agents that name a backend may fall back"); khi đó nó có thể chuyển tiếp như spawn không chỉ định.
- Khi một attempt thất bại theo cách có thể thử lại, cùng task được thử lại trên backend tiếp theo còn chỗ: **mỗi backend một attempt** (session, tab hoặc vòng lặp model và claim riêng). Attempt mà prompt có thể đã được nhận (`submission_ambiguous`) không bao giờ được thử lại, trên backend khác hay trên chính nó.
- Capacity đọc trực tiếp: backend vừa bị tắt, hết key hoặc đầy chỗ ngừng nhận agent ngay, kể cả với agent đang xếp hàng.

`agent_fanout` cho từng task bạn đưa vào hiện backend mà một spawn unattended của task đó sẽ chạy và attempt thất bại sẽ đi đâu tiếp (`routes`).

Spawn unattended trên backend đang tắt, chưa sẵn sàng hoặc không biết bị từ chối kèm lý do; backend không biết không bao giờ nhận prompt yếu của chat task.

### Agent trên model API (`model-api`)

Chủ sở hữu thêm **model endpoint** (địa chỉ, giao thức, tài khoản và header phụ tùy chọn) và gateway tự chạy vòng lặp agent: gọi model, kiểm tra tham số tool của model, rồi chạy từng tool call qua cùng pipeline với lời gọi từ MCP client (giới hạn, bảng delegation, policy, review, approval, audit, fencing). Vì vậy tool call của model cũng hỏi chủ sở hữu như của bạn. Cần biết:

- **Key không nằm trong project hay settings.** API key và giá trị header bí mật nằm trong secret storage của editor và chỉ được gửi vào bộ nhớ của gateway (gateway restart thì quên; editor gửi lại khi liên kết). Chúng không bao giờ được ghi ra đĩa, log hay view. `managed/endpoints.json` chỉ giữ phần mô tả không bí mật: id, nhãn, giao thức, base URL, *tên* header, nhãn tài khoản và giới hạn, model nhập tay và model mặc định theo loại công việc.
- **Pool key.** Một endpoint có thể có nhiều tài khoản; request đi vào tài khoản khỏe đầu tiên còn chỗ. Rate limit đưa tài khoản vào cooldown (gấp đôi, tối đa năm phút, theo `Retry-After`); request thất bại có thể được thử lại (backoff, theo `Retry-After`) và, nếu chủ sở hữu liệt kê nhiều model, chuyển sang route kế tiếp, vì một request là phép sinh thuần (tool call đã gửi đi không bao giờ chạy hai lần). Trang hiện mỗi tài khoản là Healthy, Cooling down hoặc Unusable without a key.
- **Không giả định model.** Model đến từ nhà cung cấp (**Find models**) hoặc từ chủ sở hữu (**Add a model**), kèm khả năng (tools, images, thinking) do nhà cung cấp báo hoặc chủ sở hữu khai. Model đã biết là không hỗ trợ tool sẽ bị bỏ qua.
- **Mặc định theo loại công việc.** Chủ sở hữu xếp thứ tự model cho công việc `light`, `coding`, `reasoning` và `multimodal` (`managed.routing.set`); `workload` của spawn chọn danh sách, `model` và `effort` chọn thẳng một model, `budget` đổi giới hạn.
- **Budget là bắt buộc.** Mỗi agent chạy dưới budget số request tới model, tool call, token và thời gian (mặc định 30, 100, 1 000 000 token và 20 phút, có giới hạn cứng phía trên); spawn có thể xin giá trị khác tới giới hạn cứng, và approval hiển thị chúng.
- **Endpoint.** Chỉ `https` (`http` thường chỉ cho địa chỉ loopback của máy này), không user name hay mật khẩu trong địa chỉ, redirect bị từ chối. Trần scope theo backend (mặc định `read`) áp dụng thêm lên scope spawn xin.
- **Dữ liệu rời khỏi máy.** Task và mọi kết quả tool agent đọc (kể cả nội dung file) được gửi tới host của endpoint. Approval nêu tên các host và model theo thứ tự được thử.
- **Turn chỉ kết thúc bằng `agent_complete`.** Nếu model kết thúc turn mà không gọi nó, model được yêu cầu tiếp tục một lần, sau đó attempt kết thúc `no_completion`. Transcript chỉ nằm trong bộ nhớ: thứ được lưu là event, usage, checkpoint và journal.

### Claude Web và Gemini Web

`claude-web` và `gemini-web` hoạt động như `chatgpt-web`: tab trình duyệt được quản lý, connector của chủ sở hữu, cùng claim, cùng giới hạn. Có hai điểm khác:

- **`gemini-web` chỉ đọc.** Gemini đòi xác nhận thủ công cho mọi thao tác ghi và CodeMCP không bao giờ bấm, nên trần scope của backend là `read`.
- **Phê duyệt của nhà cung cấp thuộc về nhà cung cấp.** Nếu trang đang đợi chủ sở hữu phê duyệt một tool call, attempt báo `provider_approval_pending` thay vì `no_completion` trơn và chờ bạn; không có gì được bấm thay bạn. Đặt tool của connector ở chế độ luôn cho phép (xem bên dưới) để tránh.

Mỗi backend tìm connector của bạn như sau:

- **Claude Web**: bạn thêm một connector tùy chỉnh ở Settings > Connectors và bật nó cho chat từ menu `+`. CodeMCP chỉ **đọc** công tắc đó: không bao giờ tự bật connector, và từ chối gửi khi connector chưa bật (hoặc không đọc được trạng thái). Chat là chat ẩn danh.
- **Gemini Web**: bạn thêm một custom app (MCP) vào tài khoản Gemini; danh sách `@` của trang tìm thấy nó. Adapter ghi nhận rằng custom app của Gemini cần tài khoản cá nhân (18+, Mỹ, tiếng Anh) và bật lịch sử chat; đó là quy định của Google và có thể đổi, readiness check chỉ báo những gì trang hiển thị.

Hai backend này được thêm **mà chưa chạy thật trên các site thật**. Adapter nói rõ điều đã đọc được trên trang thật (composer, menu `+` và bộ chọn model của Claude; chỉ trang chưa đăng nhập của Gemini) và đóng (fail closed) ở mọi thứ còn lại: **selector và hành vi connector chưa được xác minh**, và việc agent chạy trọn vẹn hay không phụ thuộc vào cách bạn tự thiết lập connector ở từng nhà cung cấp. Hãy coi là thử nghiệm; readiness check nói rõ nó thấy và không thấy gì.

### Thiết lập backend web: một connector cho tất cả

CodeMCP chỉ có **một connector cho mọi việc**: quyền kiểm soát nằm ở gateway, không có connector thứ hai dành riêng cho agent. Vì vậy thiết lập cần, ở mỗi nhà cung cấp bạn dùng:

1. connector đã được thêm ở nhà cung cấp (kết nối tunnel, OAuth hoặc bearer của bạn, xem [kết nối](../connections/overview.md)), tên của nó nhập ở thiết lập backend (`connectorName`: `CodeMCP` với `claude-web` và `gemini-web`, không có với `chatgpt-web`);
2. connector bật cho chat và **cho phép tất cả tool của nó** (ví dụ "Always allow" của Claude; ChatGPT và Gemini có cách tương đương). Nhà cung cấp đòi duyệt mỗi lần gọi sẽ làm agent kẹt (`provider_approval_pending`);
3. bạn tự đăng nhập trong trình duyệt backend dùng (Integrated Browser mặc định, hoặc Chrome đã cài).

Readiness check (cache 60 giây, ép chạy bằng **Check readiness** hoặc `managed.check {backend}`) báo mà không gửi tin nhắn nào:

| ID | Ý nghĩa |
| --- | --- |
| `enabled` | Chủ sở hữu đã opt-in. |
| `storage` | Mở được `state_dir/managed-agents.db` (file hỏng được cách ly thành `*.corrupt-<stamp>`; schema mới hơn giữ nguyên và tắt managed). |
| `browser` | Mở được một tab: Integrated Browser (mặc định) hoặc Chrome đã cài (`adapter: "installed"`, tùy chọn `chromePath`, `userDataDir`). |
| `signedIn` | Site đã đăng nhập, chứng minh bằng kiểm tra session của chính trang cộng composer (không bao giờ đọc cookie). Challenge chỉ báo, không giải. |
| `connector` | **Preflight** không gửi: chat riêng tư mới và connector được tìm thấy trong đó, không gửi gì (ChatGPT: gõ tên connector và thấy mention có cấu trúc; Claude: đọc công tắc connector ở menu `+`; Gemini: danh sách app `@`), xóa composer. `connectorName` là cấu hình (rỗng nghĩa là chưa sẵn sàng); `connectorAppId` tùy chọn. |

Mỗi lỗi nêu tên điều kiện còn thiếu (chưa đăng nhập, không thấy connector "X", challenge, trình duyệt không dùng được, `profile_in_use`). Không có gì được thay thế âm thầm.

### Policy: agent được làm gì ngoài scope

`agent_spawn` nhận `policy` tùy chọn, cố định suốt đời agent, CodeMCP thực thi trên mọi lời gọi của agent, và agent không đọc hay đổi được:

```json
{"tools": {"allow": ["read_file", "search_text"], "deny": ["run_command"]},
 "paths": {"read": ["src/**"], "write": ["src/**/*.ts"], "deny": ["**/*.pem"]}}
```

- `tools.allow` giới hạn agent trong các tool đó, `tools.deny` loại tool; deny thắng.
- `paths.*` là glob kiểu gitignore tính từ gốc workspace (nhiều root thì thêm tiền tố root); `deny` luôn thắng. Không có `paths` nghĩa là cả workspace như trước.
- **Thực thi ở biên file.** Gateway phân loại mọi tool; host kiểm tra đường dẫn chuẩn hóa (đã resolve symlink, từ chối `..`) của mọi file tool đọc hoặc ghi. Rename cần quyền ghi ở cả hai đầu; `lsp_rename`, `edit_apply` và `ast_rewrite` tính trọn bộ edit trước và từ chối tất cả nếu một đích nằm ngoài; tool tìm kiếm và liệt kê không bao giờ duyệt file ngoài policy.
- **Tool không thể bó vào đường dẫn bị từ chối** khi đã đặt `paths`: lệnh và process (`run_command`, `eval`, `process_*`, `test_*`, `debug_*`), trình duyệt, và tool đọc repository không có bộ lọc đường dẫn. Chủ sở hữu vẫn có thể cấp `execute` cho agent không có `paths`.
- Policy của agent con là policy của chính nó thu hẹp bởi cha: không bao giờ rộng hơn. Approval hiển thị policy hiệu lực đầy đủ.
- Chủ sở hữu có danh sách mẫu **không agent nào được chạm tới**, bất kể policy (`pathDeny`, mục **Paths agents may never touch** trên trang).

**Giới hạn, nói thẳng.** Path policy chỉ phủ các file tool của CodeMCP. **Không có OS sandbox**: lệnh mà agent được phép chạy không bị bó vào các đường dẫn (xem [bảo mật](../concepts/security.md)).

### Luồng

1. Parent gọi `agent_spawn {automation:"unattended", prompt, provider?, scopes?, policy?, model?, effort?, workload?, budget?, parentId?, idempotencyKey?, timeoutMs?}` (không có `provider`: thứ tự của chủ sở hữu chọn backend). Cần approval thông thường, hiển thị chữ **AUTONOMOUS**, backend, scope **hiệu lực**, các hạn chế, danh sách failover và **toàn bộ task** (từ chối prompt >4000 ký tự vì không thể xem đầy đủ), cộng dòng riêng của backend (host và model với `model-api`; việc một trang chat bị gõ vào với backend web). Không bao giờ được session grant bao phủ. `scopes` chỉ là tập con các category của người gọi (`read`, `write`, `execute`, `network`; **mặc định chỉ `read`**; không bao giờ delegate `control`). `execute` và `network` trao cho agent chính quyền của chủ sở hữu với lệnh, process, test và truy cập web: văn bản approval nói rõ. `timeoutMs` giới hạn tổng thời gian chạy; trần tuyệt đối (mặc định 30 phút) tính từ claim hoặc lúc bắt đầu turn và không bị child kéo dài.
2. Manager lưu agent và cấp **claim secret 256-bit dùng một lần** (chỉ lưu hash). Backend bắt đầu một attempt: backend web mở một tab cô lập (owner `managed-agents`, gắn với workspace generation), mở chat riêng tư, xác minh connector, gõ **bootstrap** (agent id, workspace, claim token, quy tắc, đoạn phục hồi khi retry) cùng task rồi bấm Send đúng một lần; `model-api` khởi động vòng lặp trong gateway và claim trong tiến trình bằng session riêng, nên model không bỏ qua được claim.
3. Model của agent web gọi **`agent_claim {agentId, claimToken}`** qua connector của bạn. Cần một MCP session: claim gắn `(principal, session)` vào attempt bằng một thao tác compare-and-consume nguyên tử. Mọi lỗi (giả, hết hạn, phát lại, từ session của chính parent, sai attempt, đã fenced, stateless, session đã gắn) đều trả `claim rejected`; lý do thật chỉ có trong audit. Owner view cho thấy child kết nối thế nào (`claimedVia`).
4. Session đã gắn là một *child*. Ở mỗi lời gọi, quyền của nó được suy lại từ trạng thái đã lưu: session phải gắn với attempt đang được claim, agent `working`, workspace và generation không đổi, tool được delegate, nằm trong scope và policy ([Tools](../reference/tools.md)). Child đã fenced, kết thúc hoặc bị thay không gọi được gì và không bao giờ lấy lại quyền của connector owner. Full Control và session grant bỏ qua prompt, không bỏ qua claim, scope hay policy; lời gọi có tác động vẫn hỏi chủ sở hữu và prompt mang `agentId` và `attempt`. Ràng buộc sống lâu hơn agent: session tombstone (`session_tombstones`, giữ ít nhất 30 ngày sau khi agent bị prune, có giới hạn) giữ session của child đã bị prune vẫn là child. Khi managed store không dùng được hoặc tra cứu ràng buộc lỗi, mọi lời gọi bị từ chối. MCP Tasks (`tasks/get|update|cancel`) thuộc về owner: session là hoặc từng là child nhận "unknown task". Lời gọi của child được ghi vào audit (`agentId`, `attempt`).
5. Child báo cáo bằng `agent_reasoning` (dòng tiến độ), `agent_checkpoint` (ghi chú phục hồi) và kết thúc turn bằng **`agent_complete {status, summary, resultMarkdown}`**. Đây là kết quả duy nhất: được lưu là **child-attested**, không bao giờ "verified". Lặp lại y hệt thì idempotent, khác thì bị từ chối. Báo cáo rỗng không phải kết quả: `summary` trống bị từ chối, `status:"completed"` thiếu `resultMarkdown` cũng vậy (`partial`, `blocked`, `cancelled` có thể chỉ có summary); lời gọi bị từ chối không đổi gì và agent tiếp tục làm. Văn bản trên trang chat không bao giờ là kết quả; nó được giữ như chẩn đoán có giới hạn, không tin cậy (`lastVisibleReply`, owner view và `agent_get`).
6. Parent đọc bằng `agent_get` / `agent_wait` (long poll, `timeoutMs` 1–60 giây; `working` không phải hoàn tất), tiếp tục bằng `agent_send` (follow-up trong **cùng chat**, hoặc cùng vòng lặp model: cùng attempt, cùng session, không claim lại) và dừng bằng `agent_cancel` (fence trước, rồi dừng sinh và đóng tab; câu trả lời cho biết tab đã được xác nhận đóng chưa). `agent_list` thêm mảng `managedAgents`. `agent_revive` bị từ chối với managed id. MCP Tasks ánh xạ managed agent về cùng trạng thái (bên dưới).

Mỗi attempt hiển thị **backend**, **route** (với `model-api`: endpoint, tài khoản, model và effort) và **usage** (request, token, tool call, thời gian) trong `agent_get`, owner view và các trang Agent backends, Managed Agents. Không bao giờ tính giá tiền.

### Rủi ro còn lại: delegation là trần, không phải sandbox

CodeMCP có **một connector cho mọi việc**; không có principal riêng cho agent. Cho tới khi một session web claim agent của nó (`agent_claim`), gateway không thể biết chat đó là child: session đó có đúng quyền bình thường của connector principal, tức connector của chính chủ sở hữu. Scope delegation và policy chỉ là trần cho session **đã claim**; chúng không bao giờ giam một model bỏ qua claim (model bị prompt injection, hoặc file/tool output bảo "đừng claim"). Không có gì trong CodeMCP gắn được chat riêng tư với agent trước lời gọi đầu tiên. (Agent `model-api` claim trong tiến trình nên khoảng hở này không tồn tại với nó.) Ranh giới thực sự vì vậy là scope của connector cộng với approval của chủ sở hữu. Với công việc managed:

- giữ **claim guard** bật (`claimGuard`, mặc định bật): khi agent đang chờ claim (tối đa 2 phút), lời gọi có tác động của session không gắn với agent nào cần chủ sở hữu duyệt **kể cả ở Full Control và Auto**. Chỉ tắt nếu chấp nhận rủi ro đó;
- dùng permission mode `ask`, để mọi lời gọi có tác động của mọi session thuộc connector vẫn hỏi chủ sở hữu (Full Control và Auto bỏ qua prompt cho child đã claim và session chưa claim như nhau), và
- cấp cho connector scope chỉ đọc (thiết lập `scopes` của OAuth, hoặc connector chỉ đọc riêng) khi task không cần gì hơn.

Nếu managed-agent database hỏng và bị reset, các tombstone mất theo: chat child đang mở đã claim trước lúc reset lại là session chưa claim với quyền bình thường của connector cho tới khi chủ sở hữu đóng nó.

### Fan-out, đồ thị parent–child và Tasks

`agent_fanout {mode?,tasks?}` (read/no approval) chỉ đưa **lời khuyên**, **không spawn**, không tăng scopes hay tạo grandchild. Với danh sách task `[{id,title?,reads?[],writes?[],workload?}]`, trả `batches` có thể chạy song song theo đợt, `conflicts` của đường dẫn ghi chồng (cha chứa con cũng conflict), `reasons` và `routes` (với từng task: backend mà spawn unattended sẽ chạy theo thứ tự của chủ sở hữu và trần scope của các backend, và attempt thất bại sẽ đi đâu tiếp).

| Mode | Tư vấn |
| --- | --- |
| `auto` (mặc định) | Tối đa `min(capacity,4)` child, writer trên path riêng |
| `conservative` | Tối đa 2 child, chỉ đọc/review |
| `aggressive` | Toàn capacity |
| `off` | Không đề xuất split/chủ động gợi ý, nhưng `agent_*` vẫn tồn tại |

`fanoutMode` lưu trong config qua `managed.configure`. Override `mode` trong tool chỉ theo principal/workspace hiện tại, không lưu disk, mất sau restart; `reset` gỡ override. `capacity` trả backend (enabled/readiness/maxAgents), global running/queued, perParent, depth, `effectiveParallel`/`freeNow`. Nếu backend không ready thì capacity 0 với lý do. Mô tả `agent_spawn`/`agent_list` chỉ hướng tới fanout tool khi mode không off.

**Graph:** `agent_spawn {parentId}` tạo child của managed agent **cùng principal**; một level, cấm grandchild, child không tự start agent. ID parent người khác như unknown. `agent_list {tree:true}` có `managedTree` (id, parentId, depth, backend, attempt, turn, lifecycle, revision, progress, result summary, children), result không chứa full report. `agent_get` có parent/children summary. Owner principal thấy riêng. Cancel parent (agent_cancel, Tasks cancel, deadline, OAuth revoke) fence/cancel live children cùng bước (`cancelled_with_parent`); parent kết thúc cách khác sẽ fence child khi timer quét (`parent_ended`).

**MCP Tasks:** client khai báo extension được `agent_spawn/agent_send` trả handle sau khi agent đã persist. Task ID `<agentId>.<turn>`; `tasks/get` trả manager state và child-attested result; `tasks/cancel` fence-first giống agent_cancel và transaction kiểm tra turn; `tasks/update` chỉ acknowledge. Handle turn cũ đọc được outcome cũ, **không update/cancel turn mới**. Turn tương lai, ID sai, caller/workspace khác → cùng `unknown task`. Bare agent ID nghĩa là turn hiện tại. Retry attempt trong cùng turn không tạo task mới.

**Workflow đã kiểm chứng: hai review độc lập**
1. `agent_fanout {tasks:[{id:"api",reads:["src/api"]},{id:"ui",reads:["src/ui"]}]}` → một batch có hai review read-only.
2. Hai `agent_spawn` scope `["read"]`, mỗi prompt yêu cầu file/line, mỗi call owner phê duyệt; hai child có Temporary Chat/MCP session riêng.
3. `agent_wait` cho từng child. Kết quả là `child-attested`; `working` chưa có result; text web không phải result.
4. Parent **tự đọc và xác minh file/dòng** trước khi tổng hợp.
5. Không ghi tự động; write conflict được fanout tách đợt, fix do parent hoặc child được duyệt riêng thực hiện.

### Khởi động agent từ `eval`

Cell [eval](../reference/eval.md) dùng `agent(...)`, `wait([...])`, `workpool(...)`, tất cả qua bridge. Mỗi start là `agent_spawn` với cùng opt-in/readiness/approval/scope/limits, tối đa **8 agent/eval call**, **4 working cùng lúc**; cell kết thúc thì agent của cell bị cancel. Managed child không tự start agent. Không có `provider` thì thứ tự định tuyến của chủ sở hữu chọn backend.

### Phục hồi

- **Không có completion:** câu trả lời cuối không có `agent_complete` được chấp nhận (trên trang chat: chờ `noCompletionGraceMs` mặc định 30s cho lời gọi muộn; với `model-api` model được yêu cầu tiếp tục một lần) → attempt kết thúc `no_completion` rồi áp dụng retry policy, có thể chuyển sang backend kế tiếp; hết attempt → failed; không bao giờ tự coi page text là completion.
- **Retry:** mở attempt **mới** (chat riêng tư mới với backend web, vòng lặp mới với `model-api`), kèm task ban đầu, checkpoint, server-observed journal (changed path/operation ID/outcome chỉ là hint) và cảnh báo effect trước **unknown**. Fence attempt cũ trước, session cũ không thể act. Không replay command; transcript của agent model API chỉ nằm trong bộ nhớ nên retry không bao giờ nối tiếp nó.
- **Ambiguous Send:** `submission_ambiguous` → **không resend**, agent failed. Auth/connector mismatch/challenge/model-effort mismatch/UI contract/rate limit → fail không retry; lỗi upstream/completion không thể chứng minh → retry.
- **Timer mặc định:** claim deadline 2 phút, inactivity 10 phút kể từ last completed child response, absolute ceiling 30 phút, tối đa 3 attempts/turn, backoff 2–30s, idle TTL 10 phút, 15s xác minh tab đã kill (nếu không → unknown). Tab turn finished giữ cho follow-up đến idle TTL, đóng sau `responseGraceMs` mặc định 8s.
- **Workspace/restart:** generation đổi interrupt mọi agent/đóng tab, block Deactivate như managed_agent Stop-eligible; restart đánh dấu live agent interrupted, không resume, giữ result đã committed. OAuth revoke cancel agent của principal và agent có child kết nối qua grant ấy.

### Giới hạn và giao diện chủ sở hữu

`maxAgents` 1–4 (trong thiết lập chung; mỗi backend web có `maxAgents` riêng, mặc định 2, và endpoint model API có giới hạn theo tài khoản) đồng thời, 16 queued, một tầng child, 16 live/principal, giữ tối đa **7 ngày/200 finished agents**. IPC chỉ owner (không MCP tool): `managed.status`, `managed.configure`, `managed.check`, `managed.endpoint.*`, `managed.routing.set`, `agents.managed.list|get|cancel|delete`. Owner view **không có secret/hash/prompt/claim token**.

File thiết lập (không bí mật, trong thư mục state của gateway, mục `managed/`): `config.json` (version 2: `fanoutMode`, `maxAgents`, `claimGuard`, `routingOrder`, `routingSpillover`, `pathDeny`), `backends/<id>.json` (mỗi backend một file: với backend web `enabled`, `termsAcknowledgedMs`, `connectorName`, `connectorAppId`, `adapter`, `maxAgents`, `responseGraceMs`, `noCompletionGraceMs`, `userDataDir`, `chromePath`; với `model-api` `enabled`, `scopeCeiling` và `budget`) và `endpoints.json` (model endpoint và model mặc định theo loại công việc). Layout một-backend của các bản trước được migrate một lần, chỉ tiến, sang `backends/chatgpt-web.json`, bản gốc giữ thành `config.json.v1`. Xem [cấu hình](../reference/configuration.md).

### Chọn browser và profile bền vững (backend web)

`adapter:"integrated"` (mặc định) dùng Integrated Browser. `adapter:"installed"` dùng Google Chrome: nếu không đặt `userDataDir`, mỗi attempt dùng browser profile tạm (phù hợp fixture local); nếu đặt `userDataDir` tuyệt đối (**không phải personal Chrome profile, không chứa `..`**), các attempt trở thành tab trong **cùng một Chrome instance** sở hữu profile.

Nếu Chrome đã có debugging port CodeMCP thì attach; nếu chưa, khởi động browser hiển thị với port loopback riêng (không `--headless`, không `--enable-automation`). Chrome đang chiếm profile nhưng không có endpoint liên lạc (mở sign-in bình thường không debugging) → `profile_in_use`, không đụng process và không mở Chrome cạnh tranh. Đóng attempt chỉ đóng tab; browser do gateway start dừng khi gateway shutdown, profile **không bị xóa**.

### Test

Gateway E2E dùng driver thật/headless browser thật với **local fixture ChatGPT DOM có nhãn mock**: spawn, preflight, Send một lần, claim qua ingress thứ hai, tool tới host có agent/attempt, complete, follow-up, cancel, tab release, signed-out/thiếu connector, ambiguous Send, page answer thiếu completion. Logic tests dùng gateway thật và scripted driver/tab double: claims, scopes, handoff, retry/recovery/restart, isolation, deactivation, revocation, failover có thứ tự, policy; backend model API chạy với một HTTP test server cục bộ phát lại hình dạng đã được tài liệu hóa của ba giao thức.

**Chưa xác minh:** các site ChatGPT, Claude và Gemini thật, connector thật qua tunnel/OAuth thật, Integrated Browser cho managed tab, và endpoint model API thật. Xem [Compatibility](../development/compatibility.md).
