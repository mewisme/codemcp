# Chat tasks và Managed agents

**Ngôn ngữ:** [English](../../guides/chat-tasks-and-managed-agents.md) · **Tiếng Việt**.

Có **hai tính năng khác nhau**: **chat task** do người dùng thực hiện thủ công và **managed agent** tự động trên ChatGPT Web cần **opt-in**. Không được đánh đồng hai cơ chế.

## Chat tasks (browser conversation agents)

CodeMCP cho phép MCP client tạo một **chat task**: một hội thoại trong giao diện web của ChatGPT (`chatgpt.com`) hoặc Claude Chat (`claude.ai`). Đây **không phải** Claude Code Web, CLI/TUI, `codex exec` hay model API; engine **không khởi động chương trình** cho chat task. Rust engine tại `crates/agents` chạy trên workspace host qua native module, lưu SQLite theo từng workspace identity trong private extension storage, không trong project.

### Chat task có thể và không thể làm gì?

- **Người dùng tự gửi và tự dán reply.** Điều khoản của hai provider cấm điều khiển consumer chat tự động (xem [Provider terms](../concepts/provider-terms.md)). Task ở `needs_user_action` (MCP `input_required`) cho đến khi người dùng mở private chat ở **Chat Tasks**, tự gửi prompt trên web và dán kết quả vào CodeMCP. Chat task không tự nhập prompt/đọc reply.
- **Interactive task không chạy unattended.** `automation:"unattended"` với `claude-chat` trả `provider_blocked`/`blocked_by_terms`. Với `chatgpt-web`, nó chuyển sang **managed agent** riêng (mặc định tắt, cảnh báo điều khoản). Interactive task vẫn yêu cầu người.
- **Chat reply không có thẩm quyền:** result mang `untrusted:true` và `resultProvenance` gồm source/provider/privacy mode/`authority:none`. Nó không gọi tool, sửa file, commit, approve hoặc truy cập filesystem. Gợi ý từ chat phải qua tool/phê duyệt thông thường.
- **Privacy mode trước tin nhắn đầu:** mở tab cho người dùng; check trạng thái hiển thị (không đọc nội dung) để xác nhận Temporary Chat (ChatGPT) hoặc Incognito (Claude). Chỉ cho **Copy prompt** sau khi xác nhận. Muốn chat thường phải xác nhận lần hai, ghi `chatMode` vào task.
- **User tự đăng nhập:** trang **Providers** cung cấp **Log in**, **Done signing in**, **Check**, **Disconnect**, **Forget** và thời gian verify lần cuối. Trang signed-out → `awaiting_login`. Selector của live site chưa được test thực tế, trạng thái không rõ báo `unknown`.
- **Prompt chỉ rời máy nếu user gửi:** `agent_spawn` cần approval, hiển thị provider và prompt (đầu/cuối với prompt dài). Không đưa secret hoặc mã không có quyền chia sẻ vào prompt.

### Công cụ

| Tool | Category | Approval |
| --- | --- | --- |
| `agent_spawn` (`provider`, `prompt`, `automation`, `outputSchema`, `timeoutMs`, `parentId`, `idempotencyKey`) | control | Có; hiện provider và prompt, có grant theo provider/session cho interactive |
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

Engine states/ownership/attempt fencing/schema/untrusted label/không spawn program; gateway negotiation/approval/routing; HTTP E2E với native engine thật; human flow với UI stub; provider mock page; VS Code host suites 1.147/Stable/Insiders. **Chưa test live provider sites** hoặc unattended interactive chat (bị cấm theo điều khoản).

## Managed ChatGPT Web agents (tự động, opt-in)

Managed agent **khác** chat task: script điều khiển **Temporary Chat** thực trên ChatGPT Web trong managed browser tab, model dùng **connector ChatGPT của chính người dùng** để gọi CodeMCP tools. Không chờ người gửi từng prompt. Chỉ chạy sau khi người dùng chủ động bật.

### Rủi ro điều khoản và opt-in

Việc script điều khiển trang ChatGPT consumer **trái với OpenAI Terms of Use theo câu chữ hiện tại** ([Provider terms](../concepts/provider-terms.md)). Có thể hỏng khi UI đổi hoặc tài khoản bị hạn chế. Tính năng **mặc định tắt**. Bật bằng `managed.configure {enabled:true, acknowledgeTerms:true}`, lưu thời điểm acknowledgement. Claude không có managed backend; `claude-chat` unattended vẫn `provider_blocked`. Không khởi động CLI agent.

### Điều kiện sẵn sàng (cache 60 giây; `managed.check` buộc kiểm tra lại)

| ID | Điều kiện |
| --- | --- |
| `enabled` | Owner đã opt-in |
| `storage` | Mở được `state_dir/managed-agents.db`; file hỏng được cách ly `*.corrupt-<stamp>`, schema mới hơn giữ nguyên và tắt managed |
| `browser` | Mở được tab Integrated Browser hoặc installed Chrome (`adapter:"installed"`, tùy chọn `chromePath`/`userDataDir`) |
| `signedIn` | Trang tự xác nhận session ChatGPT và composer; không đọc cookie; challenge chỉ báo, không giải |
| `connector` | Preflight **không gửi tin nhắn**: Temporary Chat mới, nhập `@<name>`, thấy mention chip hợp lệ, xóa composer. `connectorName` bắt buộc không có mặc định; `connectorAppId` tùy chọn |

Thất bại nêu đúng nguyên nhân: signed-out, connector không tìm thấy, challenge, browser unavailable, `profile_in_use`... Không âm thầm thay backend.

### Luồng managed agent

1. Parent gọi `agent_spawn {provider:"chatgpt-web",automation:"unattended",prompt,scopes?,parentId?,idempotencyKey?,timeoutMs?}`. Approval hiển thị **toàn task** (từ chối prompt >4000 ký tự không thể xem đầy đủ), effective scopes, chữ **AUTONOMOUS**; không cho session grant. Scopes chỉ subset `read/write/execute/network` của parent, **mặc định chỉ read**, không delegate `control`. Execute/network trao quyền OS của owner cho command/process/test/network, UI cảnh báo. `timeoutMs` giới hạn thời gian; ceiling mặc định **30 phút** từ claim/turn start, không bị child kéo dài.
2. Manager lưu agent và tạo **claim secret 256-bit dùng một lần** (chỉ lưu hash). Mở tab cô lập cho mỗi attempt (owner `managed-agents`, bind workspace generation), xác minh Temporary Chat/connector, nhập **bootstrap** gồm agent ID/workspace/claim token/rules/recovery hint nếu retry và task, nhấn Send **một lần**.
3. Model gọi `agent_claim {agentId,claimToken}` qua connector (tunnel/OAuth/bearer). Phải có MCP session; atomic compare-and-consume bind `(principal,session)` với attempt. Mọi lỗi token giả/hết hạn/replay, parent session, sai attempt, fenced, stateless, session đã bind → cùng `claim rejected`, lý do thật chỉ trong audit. Owner xem `claimedVia`.
4. Session đã claim trở thành **child**. Mỗi call gateway suy lại authority từ store: phải bind attempt hiện tại, agent đang `working`, workspace/generation khớp, tool delegable và thuộc scope ([Tools](../reference/tools.md)). Child đã fenced/finished/replaced không lấy lại quyền connector owner. Full Control/session grant có thể skip prompt nhưng không skip claim/scope; effectful child call hỏi owner với `agentId`/`attempt`. Tombstone `session_tombstones` giữ ràng buộc child ≥30 ngày sau khi agent bị prune. Store/binding lỗi → refuse tất cả call (fail closed). MCP Tasks chỉ dành cho owner session; child kể cả tombstone thấy `unknown task`. Audit lưu agent ID và attempt.
5. Child gửi `agent_reasoning` (progress), `agent_checkpoint` (recovery hint) và kết thúc turn duy nhất bằng `agent_complete {status,summary,resultMarkdown}`. Đây là result **child-attested, không verified**. Repeat y hệt idempotent, khác thì từ chối. Summary trống hoặc `completed` thiếu `resultMarkdown` bị từ chối và không ghi; `partial/blocked/cancelled` có thể chỉ summary. Text trang không phải result mà là diagnostic `lastVisibleReply` giới hạn, untrusted.
6. Parent dùng `agent_get`/`agent_wait` (long poll `timeoutMs` 1–60s; `working` không phải hoàn tất), tiếp tục với `agent_send` trong **cùng chat/session/attempt** không claim lại. `agent_cancel` fence trước, stop generation và đóng tab, báo tab đã được xác minh đóng chưa. `agent_list` bổ sung `managedAgents`; `agent_revive` từ chối managed ID.

### Rủi ro còn lại: delegation không phải sandbox

**Trước khi `agent_claim`**, gateway chưa biết session này là child. Nó có **toàn bộ quyền connector principal** giống owner; delegated scopes chỉ giới hạn session **sau claim**, không ngăn model bỏ claim do prompt injection. Không thể bind Temporary Chat trước tool call đầu tiên. Ranh giới bảo vệ thực là **scopes của connector** và **approval của owner**.

Với managed work: nên dùng **connector chỉ read** nếu đủ; giữ permission mode **Ask for Approval** để mọi effectful call, kể cả session chưa claim, vẫn hỏi owner. Full Control/Auto có thể skip prompt cho cả child đã claim và session chưa claim. Nếu managed-agent database corrupt/reset, tombstones mất, chat child cũ còn mở có thể thành session unclaimed với quyền connector; phải đóng nó.

### Fan-out, đồ thị parent–child và Tasks

`agent_fanout {mode?,tasks?}` (read/no approval) chỉ đưa **lời khuyên**, **không spawn**, không tăng scopes hay tạo grandchild. Với danh sách task `[{id,title?,reads?[],writes?[]}]`, trả `batches` có thể chạy song song theo đợt, `conflicts` của đường dẫn ghi chồng (cha chứa con cũng conflict), `reasons`.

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

Cell [eval](../reference/eval.md) dùng `agent(...)`, `wait([...])`, `workpool(...)`, tất cả qua bridge. Mỗi start là `agent_spawn` với cùng opt-in/readiness/approval/scope/limits, tối đa **8 agent/eval call**, **4 working cùng lúc**; cell kết thúc thì agent của cell bị cancel. Managed child không tự start agent.

### Phục hồi

- **Không có completion:** text final trên trang không có `agent_complete` → chờ `noCompletionGraceMs` mặc định 30s, attempt kết thúc `no_completion` rồi áp dụng retry policy, hết attempt → failed; không tự coi page text là completion.
- **Retry:** mở Temporary Chat **mới**, kèm task ban đầu, checkpoint, server-observed journal (changed path/operation ID/outcome chỉ là hint) và cảnh báo effect trước **unknown**. Fence attempt cũ trước, session cũ không thể act. Không replay command.
- **Ambiguous Send:** `submission_ambiguous` → **không resend**, agent failed. Auth/connector mismatch/challenge/model-effort mismatch/UI contract/rate limit → fail không retry; lỗi upstream/completion không thể chứng minh → retry.
- **Timer mặc định:** claim deadline 2 phút, inactivity 10 phút kể từ last completed child response, absolute ceiling 30 phút, tối đa 3 attempts/turn, backoff 2–30s, idle TTL 10 phút, 15s xác minh tab đã kill (nếu không → unknown). Tab turn finished giữ cho follow-up đến idle TTL, đóng sau `responseGraceMs` mặc định 8s.
- **Workspace/restart:** generation đổi interrupt mọi agent/đóng tab, block Deactivate như managed_agent Stop-eligible; restart đánh dấu live agent interrupted, không resume, giữ result đã committed. OAuth revoke cancel agent của principal và agent có child kết nối qua grant ấy.

### Giới hạn và giao diện chủ sở hữu

`maxAgents` 1–4 (mặc định 2) đồng thời, 16 queued, một tầng child, 16 live/principal, giữ tối đa **7 ngày/200 finished agents**. IPC chỉ owner (không MCP tool): `managed.status`, `managed.configure`, `managed.check`, `agents.managed.list|get|cancel`. Owner view **không có secret/hash/prompt/claim token**.

### Chọn browser và profile bền vững

`adapter:"integrated"` (mặc định) dùng Integrated Browser. `adapter:"installed"` dùng Google Chrome: nếu không đặt `userDataDir`, mỗi attempt dùng browser profile tạm (phù hợp fixture local); nếu đặt `userDataDir` tuyệt đối (**không phải personal Chrome profile, không chứa `..`**), các attempt trở thành tab trong **cùng một Chrome instance** sở hữu profile.

Nếu Chrome đã có debugging port CodeMCP thì attach; nếu chưa, khởi động browser hiển thị với port loopback riêng (không `--headless`, không `--enable-automation`). Chrome đang chiếm profile nhưng không có endpoint liên lạc (mở sign-in bình thường không debugging) → `profile_in_use`, không đụng process và không mở Chrome cạnh tranh. Đóng attempt chỉ đóng tab; browser do gateway start dừng khi gateway shutdown, profile **không bị xóa**.

### Test

Gateway E2E dùng driver thật/headless browser thật với **local fixture ChatGPT DOM có nhãn mock**: spawn, preflight, Send một lần, claim qua ingress thứ hai, tool tới host có agent/attempt, complete, follow-up, cancel, tab release, signed-out/thiếu connector, ambiguous Send, page answer thiếu completion. Logic tests dùng gateway thật và scripted driver/tab double: claims, scopes, handoff, retry/recovery/restart, isolation, deactivation, revocation.

**Chưa xác minh:** ChatGPT live site, connector thật qua tunnel/OAuth thật, hoặc Integrated Browser cho managed tab. Xem [Compatibility](../development/compatibility.md).
