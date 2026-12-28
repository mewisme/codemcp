# Operations, Deactivation và Permission Modes

**Ngôn ngữ:** [English](../../guides/permissions-and-operations.md) · **Tiếng Việt**.

Tài liệu giải thích CodeMCP đang chạy công việc nào, cách dừng, nguyên nhân không thể deactivate và phạm vi quyền của từng mode.

## Phân biệt call và resource

| | **Call** | **Resource** |
| --- | --- | --- |
| Bản chất | Một MCP tool request | Thứ do call tạo nhưng tồn tại lâu hơn call |
| Ví dụ | `edit_file`, `run_command` trong lúc thực thi | Process, test run, debug session, browser session, lượt chạy subagent, kernel/cell `execute`, program download |
| Nơi quản lý | SQLite journal của coordinator (bảng `operations`) | Owner thực sự: workspace host hoặc gateway |
| Kết thúc | Khi call trả result hoặc hết deadline | Khi owner quan sát resource đã kết thúc |
| Liên kết | Không | `parentId` của operation đã tạo ra resource |

Operations page và `operations.*` tổng hợp các registry **khi được hỏi**, không lưu bản sao thứ hai trong gateway. Call đã kết thúc dù sinh resource vẫn không còn là running call trong list.

## Ownership và vòng đời

```mermaid
flowchart LR
  C[MCP client] --> G[Gateway admission]
  G --> P{Permission mode}
  P -->|deny| X[Refused]
  P -->|ask| A[Approval trong active window]
  P -->|auto| D[Journal: dispatched]
  A -->|allow| D
  A -->|deny/timeout| X
  D --> H[Workspace host]
  H --> F[completed/failed/cancelled/unknown]
  H -.-> R[(process, test, debug)]
  G -.-> B[(browser session, lượt chạy subagent)]
  U[Operations] -->|stop| G
```

Các state: `pending`, `running`, `cancel_requested`, `terminating`, `completed`, `failed`, `cancelled`, `unknown` và `reconciled` sau reconcile. Terminal state không thể quay lại; result đến trễ không được ghi đè terminal state.

**Requested ≠ confirmed**: khi yêu cầu Stop, chỉ hiển thị `cancel_requested`/`terminating` đến khi owner thực sự quan sát kết thúc (process exit, `onDidTerminateDebugSession`, call settled). Không chứng minh được thì `unknown`, **không nói đã stopped**.

## Dừng từng loại tài nguyên

| Loại | Hành động Stop | Khi nào xác nhận |
| --- | --- | --- |
| Call | `host.cancel` hoặc signal cancel gateway-local call | Call `cancelled`; không đụng call thuộc activation khác |
| Process/test | Abort và kill cả **process tree** | Xác minh tree đã biến mất: Unix process group không tồn tại; Windows kiểm tra PID + creation time của descendants trước kill, retry survivor. `confirmed:true` **chỉ** với `proof:gone`; survivor/không inspect được → `unknown` |
| Debug | Stop debug session **CodeMCP khởi chạy** | Session biến mất, nếu chưa thì `terminating`. Session user tự start/adopt không được dừng tự động |
| Browser | Close session | Session không còn |
| Lượt chạy subagent | Hủy khi đang chờ hoặc đang chạy | Lượt chạy đã kết thúc; **không block Deactivate** vì nó kết thúc cùng workspace. Lệnh gọi nó đã gửi đi là một row riêng và block như mọi lệnh gọi khác |
| Eval kernel/cell | Interrupt cell; kill process tree khi kết thúc kernel | Tree xác minh gone, nếu không thì unknown |
| Bun download | Cancel install | Install hết chạy (kiểm tra tối đa 3 giây, chưa xong → terminating); **không block Deactivate** vì thuộc CodeMCP chứ không phải workspace |

Stop do **người dùng trong cửa sổ local** thực hiện qua authenticated IPC, không cần client remote có administrative quyền; remote MCP caller không được điều khiển tác vụ người khác.

## Deactivate workspace

`coordinator.deactivate` luôn giữ **quiesce fence** suốt quá trình (nhiều attempt đồng thời cùng giữ; chỉ gỡ khi attempt cuối kết thúc) và kiểm tra lại coordinator **lẫn workspace host** trước khi giải phóng lease.

1. **Không có `stopEligible`:** từ chối nếu còn MCP-owned resource hoặc effectful call. Không âm thầm kill; trả danh sách blocker từ `operations.blockers`: loại, caller, tuổi, state, có dừng được không.
2. **Có `stopEligible` — Stop eligible & Deactivate:** gateway quiesce (không cho effectful call mới; read vẫn được), yêu cầu stop mọi blocker có thể stop, đợi tối đa **10 giây** để owner xác nhận. Chỉ release lease sau khi đọc lại và không còn call/resource hoạt động hoặc kết quả chưa rõ. Nếu còn, từ chối và giữ danh sách.
3. **Outcome unknown** không tự mất khi stop resource khác. `coordinator.reconcile` chỉ mở blocked workspace, hoặc xóa các call unknown của workspace đang active (không bao giờ xóa call đang chạy), khi nhận `acknowledged:true` sau khi UI liệt kê các operation unknown và người dùng xác nhận đã kiểm tra.

Admission, Stop, Deactivate và activation mới được đồng bộ bằng transaction của coordinator. Request generation cũ trả `NotActive`/`WorkspaceChanged`; activation mới chờ effectful call như quy tắc cũ.

## Ma trận lỗi

| Tình huống | Kết quả |
| --- | --- |
| Host không trả `operations_snapshot` | `hostAnswered:false`, Deactivate **bị từ chối** (`RemoteDisconnected`), không bịa row |
| List dài hơn một trang | UI paging có giới hạn và thông báo khi chỉ hiển thị một phần; blocker tính trên **mọi** row |
| Reconcile với `acknowledged:true` | Host được yêu cầu bỏ resource không thể chứng minh đã dừng, **không** báo chúng đã stopped |
| `host.cancel` ID đã xong/activation cũ | `cancelRequested:false`, không leak ID người khác |
| Process không chịu kill | `cancel:unknown`, tiếp tục block |
| Debug adapter không stop | `terminating`, chưa confirmed |
| Gateway restart khi còn call | Những call thành `unknown`, không replay; workspace không thể được giải phóng đến khi reconcile |
| Host không stop hết khi đổi workspace | Lease từ chối `Conflict` đến khi drain bounded không còn survivor/unknown; leftovers hiển thị blocker |
| Process hết nhưng không có kết quả đáng tin | `unknown`, không auto-clean/age-out; stop tiếp chỉ xử lý process đã nhận dạng; reconcile có xác nhận mới drop được |
| Holder window hoặc remote host disconnect khi effectful call mở | Lease `blocked` với `holderLost`/`remoteDisconnected` |
| Stop đồng thời completion | Terminal state đầu tiên thắng; stop lần hai `no longer running` |
| Cửa sổ khác đòi stop | Từ chối, chỉ holder stop |
| Call thuộc principal khác | Vẫn hiển thị metadata đã làm sạch cho người dùng local; stop qua owner-bound path |

## Các permission mode

`policy.rs` là nơi duy nhất quyết định ask/auto/deny:

| Mode | Read | Write | Execute | Network | Control |
| --- | --- | --- | --- | --- | --- |
| Read Only | allow | deny | deny | deny | deny |
| Ask for Approval (mặc định) | allow | ask | ask | ask | ask |
| Auto Execute | allow | ask | auto | ask | ask |
| Trusted Workspace | allow | auto | auto | ask | ask |
| Full Control | allow | auto | auto | auto | auto |

*Execute* không chỉ là lệnh shell: còn có code cell, test run, evaluate trong debugger, và trong trình duyệt là script chạy trong trang (`browser_evaluate`, `browser_init_script`) cùng việc import/export cookie và storage. Auto Execute và Trusted Workspace chạy tất cả mà không hỏi, kể cả trong trang bạn đã đăng nhập.

Mode được áp dụng **sau** xác thực, scopes, Workspace Trust, ownership, argument validation, path guards, rate limit và review mỗi call. **Full Control không bypass bất kỳ bước nào**: tunnel/key chỉ được cấp ít scope vẫn bị giới hạn; command quá dài để hiển thị vẫn từ chối; credential file vẫn được bảo vệ; call vẫn được audit (`approval:auto` và mode). Dừng công việc của chính mình không hỏi ở bất cứ mode nào.

Mode lưu theo workspace identity trong `permissions.json` của state dir, mặc định Ask for Approval, không suy ra từ grant trước. Đổi mode hủy tất cả session grant; approval đang mở không tự được duyệt, mode mới có thể deny dù quyết định allow vừa gửi đến. Chọn Full Control phải xác nhận rõ ràng.

### Chờ phê duyệt

Client MCP tự bỏ một lời gọi sau một thời gian, thường nhanh hơn lúc bạn kịp trả lời. Vì vậy lời gọi chỉ chờ bạn trong request khoảng 20 giây. Sau đó:

1. Client nhận `status: pending_approval` kèm `approvalId`. Prompt vẫn mở trong VS Code (và trên Telegram nếu bạn dùng) trong 10 phút.
2. Client gọi `wait` với `action: "approval"` (ở [code mode](../reference/mcp-modes.md) thì qua `execute`) cho đến khi bạn quyết định. Khi bạn cho phép, gateway chạy lời gọi đúng một lần và client lấy kết quả.
3. Client gọi lại lời gọi cũ thì nhận đúng ticket đó: một prompt, một lần chạy. Khi lời gọi đã kết thúc, kết quả chưa ai lấy chỉ được đưa cho đúng session MCP đã gọi; cùng lời gọi từ session khác là một lời gọi mới. Client mất kết nối không làm prompt biến mất; client hủy request thì có, kéo theo mọi prompt của code mà request đó đang chạy. Khi workspace đổi hoặc kết nối bị thu hồi, ticket kết thúc và không có gì chạy.

Ticket thuộc về client đã gọi; mỗi client có tối đa 8 ticket đang mở, lời gọi thêm sẽ chờ trong request. Ticket chỉ nằm trong bộ nhớ: gateway khởi động lại thì id không còn được nhận ra và client được nhắc kiểm tra kết quả trước. Client chưa lấy danh sách tool hiện tại không biết `wait`, nên lời gọi của nó chờ trong request theo thời gian đặt ở `codemcp.timeouts.waitSeconds`: hãy làm mới danh sách tool. Lời gọi do code trong `execute` thực hiện không sống lâu hơn cell, nên prompt đóng theo `timeoutMs` của cell. Lệnh gọi do [subagent](subagent.md) thực hiện cũng không có ticket: nó chờ ngay trong lượt chạy và bị từ chối nếu không ai trả lời trong thời gian `codemcp.timeouts.waitSeconds` (mặc định 2 phút). Lượt chạy tiếp tục mà không có lệnh gọi đó.

**Chuyển kết nối.** Kết nối OAuth thuộc workspace đã được duyệt. Khi client gọi tool sau khi bạn kích hoạt workspace khác, lời gọi bị từ chối và bạn được hỏi, trong VS Code và trên Telegram, kết nối có được chuyển theo không. Client chờ bằng `wait`; lời gọi bị từ chối không bao giờ được chạy hộ, vì đường dẫn của nó thuộc workspace cũ.

**Chuyển workspace từ Telegram.** Owner có quyền *Chuyển sang workspace khác đang mở* kích hoạt được mọi cửa sổ VS Code đang mở từ `/workspace`. Mọi kết nối được chuyển theo mà không hỏi. Việc chuyển bị từ chối khi còn việc đang chạy hoặc phê duyệt đang chờ. Mọi client đã biết lúc đó đều được báo: kết quả đọc kèm ghi chú, và lời gọi thay đổi đầu tiên bị trả lại một lần với `WorkspaceChanged` mà không chạy. Các chat dùng chung một kết nối được tính là một client, nên chỉ chat đầu tiên bị chặn.

**Chuyển workspace trong VS Code.** Client đi theo workspace đang hoạt động (OpenAI tunnel và bearer token) cũng được báo như vậy khi bạn kích hoạt workspace khác trong editor. Client OAuth ở lại với workspace của nó và bị từ chối như mô tả ở trên. Giải phóng rồi kích hoạt lại đúng workspace đó thì không báo gì.

### Khi client hủy, mất kết nối hoặc mất quyền truy cập

| Sự kiện | Lời gọi đang chờ bạn | Lời gọi đang chạy | Thứ mà lời gọi để lại đang chạy |
| --- | --- | --- | --- |
| Client hủy request (`notifications/cancelled` trong phiên MCP của nó) | prompt được gỡ và không có gì chạy | bị dừng như khi dừng từ trang Operations | chạy tiếp |
| Mất kết nối | tiếp tục theo ticket | chạy tiếp. Nếu client biết `wait`, gọi lại đúng lời gọi đó sẽ tìm thấy lần đang chạy, hoặc kết quả trong 10 phút, và không khởi động gì thêm | chạy tiếp |
| Token hoặc grant bị thu hồi hay hết hạn, hoặc cách đăng nhập đó bị tắt | prompt được gỡ và không có gì chạy | bị dừng | process, test run, debug session, shell, code kernel và phiên trình duyệt của client bị kết thúc. Thứ gì không chứng minh được là đã kết thúc vẫn nằm trên trang Operations |
| Cell `execute` tạo lời gọi kết thúc hoặc bỏ lời gọi đó | prompt được gỡ và không có gì chạy | bị dừng | chạy tiếp |

Client không có phiên MCP thì không hủy được request: nó chỉ có thể ngắt kết nối.

### Plan mode và work plan

Plan mode không phải permission mode và không đổi bảng trên. `plan_mode_enter` chỉ giới hạn một session MCP chính (đọc, sửa work plan, subagent chỉ-đọc); mode của workspace, các session khác và việc đang chạy không bị ảnh hưởng. Tool `plan_*` chỉ ghi plan store riêng nên không hỏi, và dùng được ở Read Only với scope Write; `plan_delete` hỏi như mọi thao tác ghi. Plan được duyệt trên trang Control Center riêng. Chi tiết: [Plan mode](../reference/tools.md#plan-mode), [Security](../concepts/security.md#plan-mode).

## Execution logs

Input mà command/process/test/eval cell nhận (command, cell source, stdin) và masked stdout/stderr có thể được giữ trong **log mỗi run** tại folder private của workspace host `globalStorage/.../scratch/exec-logs/`.

**Bảo vệ nơi lưu:** macOS/Linux dir `0700`, file `0600` (thiết lập và kiểm tra khi tạo). Windows áp dụng ACL chỉ cho user bằng `icacls`, đọc lại để xác minh trước khi ghi; các run đầu đợi thiết lập hoàn tất. Nếu không tạo hoặc bảo vệ được folder, **không ghi log cho run mới**, bỏ output đang chờ, Operations báo nguyên nhân; run không bị hủy.

Log chỉ chứa text đã mask secrets (kể cả secret băng qua nhiều chunk), độc lập terminal. **Đóng terminal không xóa log; xóa log không dừng run hay đóng terminal.**

**Mở và xem log**

- Các row process/test/command/eval trong Operations có **Open log** bên cạnh **Open terminal**; Logs section liệt kê log mới theo loại, state, result, dung lượng và tuổi.
- **CodeMCP: Open Execution Log** mở Quick Pick. File log mở **read-only** trong editor group bên cạnh, không giành focus. Đọc trang tối đa **256 KiB** nên log 8 MiB vẫn mở nhanh. Khi run còn chạy, document refresh khoảng mỗi giây, chỉ lấy phần mới và khi text thay đổi. Khi run kết thúc hoặc tab ẩn/đóng thì dừng, giải phóng text.
- **Clear logs of this workspace** / **Clear logs of all workspaces** xóa bản sao ngay, báo số lượng. Lệnh Command Palette có hai biến thể và **CodeMCP: Clear Execution Logs…** để chọn. Log workspace khác có nhãn **Another workspace** nhưng không lộ identity. Không hỏi confirm vì chỉ xóa bản sao; log của run đang chạy sẽ bắt đầu lại trống, run vẫn tiếp tục; tab log mở hiện note thay vì stale text.

**Retention và giới hạn**

- `codemcp.logs.retentionHours` mặc định **24 giờ**, chọn 1–168; auto cleanup mỗi phút sau khi run kết thúc. `codemcp.logs.autoCleanup` mặc định bật; tắt giữ log đến khi clear hoặc quota count/size dọn bớt.
- **Không tự xóa log đang chạy**. Mỗi log tối đa **8 MiB**, output đang chờ disk giới hạn **4 MiB/log**, một dòng lưu tối đa **64 KiB**; phần cắt luôn được đánh dấu. Tổng dung lượng có giới hạn.
- Mỗi window có folder riêng, xóa khi đóng. Folder của window crash chỉ được xóa sau khi process đã chết và heartbeat cũ hơn **5 phút**; folder có khả năng vẫn chạy không bao giờ xóa dù cũ.
- `codemcp.logs.enabled` mặc định bật; tắt thì run mới không ghi và Operations nêu lý do/cách bật.

**Không lưu input mặc định:** vì command/cell có thể chứa secret mà pattern không nhận diện, log khởi đầu bằng note `input not recorded (logging of input is off)`. Bật `codemcp.logs.logInput` mới lưu input đã mask các từ khóa như `--password`, `--token`, `-p=`, Authorization header, credential trong URL. Mask **best effort**, không thể cam kết hết. Title log vẫn là dạng ngắn đã che.

**Logs không được mở cho AI tools**: chỉ người dùng editor đọc; không MCP tool nào list/read execution log. AI vẫn chỉ xem output nó có quyền lấy qua `process_output`/`artifact_read`.

## Bản đồ mã nguồn

| Khu vực | File |
| --- | --- |
| Journal | `crates/coordinator/src/store.rs` (ingress/timing/summary/stop/list/get/retention) |
| Registry/Stop/Deactivate | `crates/gateway/src/operations.rs`, `hub.rs` |
| Modes | `crates/gateway/src/policy.rs`, `backend.rs`, `governance.rs` |
| Workspace host | `extensions/codemcp/src/workspace/{operations,processes,debug,host}.ts` |
| Approvals | `extensions/codemcp/src/ui/{approvals,approval-detail,approval-vscode,approval-preview,approval-preview-vscode}.ts`, `src/webview/approval-detail.tsx` |
| Control Center | `extensions/codemcp/src/ui/presentation/*`, `control-center.ts`, `panels.ts` |
| Execution logs | `extensions/codemcp/src/workspace/exec-log.ts`, `src/ui/log-viewer.ts`, `src/ui/logs.ts`, `src/ui/presentation/logs-blocks.ts` |

## Lượt chạy subagent

[Lượt chạy subagent](subagent.md) là công việc của client đã khởi động nó, trong đúng activation của workspace mà nó bắt đầu. Trong `operations.list` nó là một row loại `subagent` với công cụ `subagent_start`, và hủy được khi đang chờ hoặc đang chạy.

Khi một lượt chạy bị hủy, thất bại hoặc bị ngắt, lệnh gọi đang dở của nó bị dừng, các process và test run nó đã khởi động cũng vậy. Lượt chạy đã hoàn tất để lại process cho client của nó, client đó liệt kê và dừng được chúng. Shell và code kernel của lượt chạy luôn kết thúc cùng nó.

Lượt chạy không bao giờ block Deactivate. Nó kết thúc là `interrupted` khi workspace thật sự được giải phóng, hoặc `unknown` khi một lệnh gọi có tác động đang dở và không xác minh được kết quả; handoff mới chỉ đang chờ thì không kết thúc nó. Nó không bao giờ chuyển sang workspace khác, tiếp tục lại hay chạy lại. Lệnh gọi công cụ mà lượt chạy đã gửi đi là một row riêng và block như mọi lệnh gọi khác.

Khi quyền truy cập của client đã khởi động lượt chạy kết thúc (ví dụ OAuth grant bị thu hồi), lượt chạy cũng kết thúc. Mỗi lệnh gọi có tác động của lượt chạy hỏi theo permission mode.