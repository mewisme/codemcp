# Execute — kernel thực thi mã cho MCP client

**Ngôn ngữ:** [English](../../reference/eval.md) · **Tiếng Việt**.

`execute` chạy một cell Python hoặc JavaScript/TypeScript trong **kernel giữ trạng thái**, trả kết quả theo thứ tự. Globals tồn tại qua các cell cùng session để client tải dữ liệu một lần rồi tiếp tục phân tích. Có bốn tool nhỏ để quản lý kernel. Toàn bộ chạy trên **workspace host** (local, WSL, SSH, container), **không chạy trong extension host process của VS Code**.

Công cụ này tên là `eval` ở các bản trước; không có alias. `execute` còn có action `call` để gọi một công cụ gốc mà không khởi
động runtime. Trong [code mode](mcp-modes.md) (mặc định), client chỉ thấy `search` và `execute`; trang này mô tả việc chạy code
(`action: "run"`, mặc định).

## Tin cậy: đây là thực thi mã bất kỳ

`execute` thuộc category **execute**. Cell chạy với quyền hệ điều hành của user mở editor, có thể đọc/ghi mọi file user truy cập được, khởi động process, dùng mạng. **CodeMCP không sandbox**; lọc environment chỉ giảm lộ bí mật vô tình.

- Permission mode quyết định có hỏi không. Nếu hỏi, approval hiển thị runtime và **toàn bộ code** đã validate, không lấy từ summary bị cắt. Cell không hiển thị đủ (>65536 ký tự hoặc >256 KiB text, có control/Bidi formatting ngoài newline/tab/carriage return, title quá dài) bị từ chối trước khi mở trang.
- Allow once chỉ áp dụng call đó. Allow for session chỉ áp dụng **cell giống hệt** và riêng `execute`, không cấp quyền cho tool khác.
- Workspace phải trusted như mọi execute tool.
- Cell có thể gọi CodeMCP tool qua [capability bridge](#gọi-codemcp-tool-từ-cell). **Mỗi nested call** tự đi qua permission mode/approval như call trực tiếp. Đồng ý chạy code **không** đồng nghĩa đồng ý các tool nó sẽ gọi.
- Chỉ bridged calls được policy kiểm soát riêng. `open()`, `subprocess`, `Bun.spawn`, `node:fs` và các API ngôn ngữ thông thường vẫn có quyền của user.

## Các tool

| Tool | Category | Approval | Mục đích |
| --- | --- | --- | --- |
| `execute` | execute | Theo permission mode | Chạy một cell |
| `execute_sessions` | read | Không | Liệt kê kernel của caller |
| `execute_status` | read | Không | Trạng thái, version, limit của runtime; tùy chọn session hoặc background job |
| `execute_interrupt` | control | Không | Dừng cell đang chạy hoặc background job của caller |
| `execute_reset` | control | Không | Bỏ globals của một session |

`execute_interrupt`/`execute_reset` chỉ dừng công việc **của caller**, không khởi động tác vụ, nên không bị permission mode chặn và không hỏi. Lượt chạy [subagent](../guides/subagent.md) không bao giờ được dùng control tool.

### Arguments của `execute`

| Argument | Ý nghĩa |
| --- | --- |
| `action` | `run` (mặc định) chạy cell theo các argument dưới. `call` gọi một công cụ qua `tool` và `args`; xem [Chế độ MCP](mcp-modes.md#execute). |
| `language` | Bắt buộc `py` (CPython), `js` hoặc `ts` (Bun). `ts` dùng chung kernel Bun với JavaScript |
| `code` | Bắt buộc, 1–65536 ký tự |
| `title` | Nhãn tùy chọn tối đa 120 ký tự cho Operations |
| `root` | Workspace root index, mặc định 0; phải là file system thật |
| `sessionId` | Tên session của caller (`A-Za-z0-9._:-`, ≤64 ký tự), mặc định `default` |
| `timeoutMs` | 1–600000, mặc định 120000 |
| `reset` | Reset globals trước cell |
| `persistent` | Mặc định `true`; `false` dùng kernel tạm, không kết hợp `sessionId`/`reset` |
| `background` | Mặc định `false`; `true` cho cell chạy tiếp sau `foregroundMs` |
| `foregroundMs` | 0–30000, mặc định 5000; chỉ khi `background:true` |

Gateway và workspace host validate cùng fixture `crates/gateway/tests/fixtures/eval-args.json`.

## Ngôn ngữ và runtime

| Language | Runtime | Nguồn |
| --- | --- | --- |
| `py` | CPython | Interpreter CodeMCP tìm thấy trong máy; nếu máy không có bản dùng được, Asset Manager tải và xác minh một bản CPython, giữ ở private storage |
| `js`, `ts` | Bun | Asset Manager tự tải và xác minh SHA-256, giữ ở private storage |

`execute_status` báo `ready`, `provisioning`, `unavailable`, `unsupported`, `disabled` (theo `codemcp.eval.<runtime>.enabled`); có version và lý do không lộ path. Cell cần một runtime chưa tải sẽ bắt đầu tải, hoặc chờ lượt tải đang diễn ra, tối đa 90 giây. Lượt tải vẫn tiếp tục khi lần chờ đó hoặc cell kết thúc, nên lần gọi sau không phải tải lại từ đầu. Kiểm tra trạng thái không bao giờ tải gì. Runtime không dùng được → `UnsupportedCapability` kèm lý do, không ảnh hưởng runtime khác. UI **Control Center → Runtimes & Assets** dùng cùng trạng thái ([Hướng dẫn](../guides/runtimes-and-assets.md)).

## Session và state

Kernel gắn với **workspace identity/activation, principal đã xác thực, lượt chạy subagent nếu có, workspace root, runtime, sessionId**. Caller chỉ được chọn alias và root index **trong namespace của chính họ**. Caller khác, lượt chạy subagent khác, activation/root khác không thể đọc/reset session, ID của người khác không phân biệt với ID không tồn tại. `kernelId` là opaque ID, không tự mang quyền.

- **Thứ tự:** mỗi session chạy cell tuần tự theo thứ tự submit, tối đa **8 cell đang chờ**. Session khác chạy đồng thời, toàn editor tối đa **4 cell cùng chạy**; vượt sẽ đợi theo thứ tự.
- **State:** cell thành công giữ globals; cell lỗi có thể đã thay đổi globals trước khi fail.
- **Reset:** `reset:true` hoặc `execute_reset` xóa globals của **một runtime/session**; execute_reset còn dừng cell đang chạy và drop hàng đợi, không ảnh hưởng session/runtime khác.
- **Cell chưa bắt đầu:** interrupt hoặc reset cũng tác động tới cell có kernel đang khởi động hoặc đang chờ một trong 4 chỗ chạy: cell đó báo `Cancelled` và không bao giờ chạy. Sau interrupt, các cell phía sau vẫn chạy.
- **Kernel chết:** result `died`, `stateLost:true`, cell **không replay**, cell đang đợi cùng kernel fail `Conflict`. Cell tiếp theo tạo kernel mới và báo state cũ đã mất. Tương tự sau idle stop, LRU eviction, kill timeout hoặc kill ngoài.
- **Interrupt/timeout:** yêu cầu cooperative stop; nếu cell không kết thúc kịp, cả process tree bị kill: kernel tự làm việc này sau **2 giây** (Python) hoặc **1,5 giây** (Bun), và chậm nhất sau **3 giây** CodeMCP sẽ làm; result phân biệt state vẫn còn hay mất và `termination.outcome=gone/survivors/unknown`. Không báo confirmed nếu không chứng minh được.
- **Quota:** tối đa **8 kernel/caller**, **16/editor**. Khi full, LRU idle kernel bị stop; nếu tất cả busy thì `RateLimited`. Idle **30 phút** sẽ stop.
- **Lifetime:** dừng toàn bộ kernel/process tree khi activation kết thúc (handoff, mất lease, deactivate, đóng window/remote disconnect); khi đóng window, CodeMCP đợi vài giây cho việc này. Không chuyển kernel sang workspace khác. Activation đổi khi cell đang đợi/chạy → `WorkspaceChanged`.

## Background jobs

Mặc định `execute` call đồng bộ: trả khi cell xong; cell không được chạy lâu hơn call. Bật `background:true` khi dự kiến công việc lâu:

1. Call chờ tối đa `foregroundMs`. Nếu cell xong trong thời gian này, trả result bình thường, **không tạo job**.
2. Nếu chưa xong, trả `state:"background"` và `jobId` (`evj-` + 16 hex), **không kèm output**; cell tiếp tục trong kernel.
3. `execute_status {jobId}` hiển thị `queued`/`running`/`stopping` hoặc trạng thái cuối `completed`/`failed`/`cancelled`/`timedOut`/`died` và kết quả hoàn chỉnh. `waitMs` 0–30000 đợi hoàn tất.
4. `execute_interrupt {jobId}` interrupt như cell thường; queued job được drop.

`timeoutMs` gốc tính từ lúc **cell bắt đầu**, không kéo dài. Cell vẫn là một operation `eval_cell`, dừng được trên Operations, kết thúc khi activation hết. Job thuộc principal/lượt chạy subagent/activation của caller; ID ngoại lai như unknown. Tối đa **4 job/caller**, **8/editor** đồng thời. Call `background:true` chiếm một chỗ ngay khi được nhận và trả lại khi cell kết thúc; kết quả đã xong đọc được **10 phút**, tối đa 40 completed jobs. Approval cảnh báo code tiếp tục chạy nền.

**Quan trọng:** Sau khi `execute` call trả về background job, cell **không còn gọi CodeMCP tools được**: nested call trả `ToolError UnsupportedCapability` vì bridge cần parent `execute` call đang chạy. Nested call còn dở lúc chuyển sang nền bị cancel.

## Gọi CodeMCP tool từ cell

Hai runtime có wrapper mỏng trên danh mục tool gateway công bố:

| Helper | Python | JavaScript/TypeScript |
| --- | --- | --- |
| Tool | `await tool.read_file(path="a.txt")` hoặc `await tool.read_file({"path":"a.txt"})`; `tool.call(name,args)` | `await tool.read_file({path:"a.txt"})`; `tool.call(name,args)` |
| Đọc file | `read(path)` (blocking) | `await read(path)` |
| Ghi file | `write(path,content,overwrite=True)` | `await write(path,content,{overwrite:true})` |
| Command | `sh(command)` | `await sh(command)` |
| Help/list | `tool.list()`, `tool.help()`, `tool.help("write_file")` | Tương ứng với await |
| Rich output | `output(x)`, `display(x)` | `output(x)`, `display.json(x)`, `display.table(rows)`… |
| Tiến trình | `phase(title)`, `log(message,data=None)` (hiện trong `notes` của result; data nối sau message dưới dạng JSON) | Cùng ý nghĩa |
| Runtime facts | `runtime()` | `runtime()` |

`read`/`write`/`sh` **không bypass policy**: tương ứng `read_file`/`write_file`/`run_command` và có approval riêng. `tool.list`/`tool.help` lấy danh sách caller có quyền sử dụng, không liệt kê tool cấm trong cell.

ToolResult gồm `text`, `structured`, `images` (`mime` + base64 `data`), `content`, `artifact_id`/`artifactId` và `truncated`. Call fail/deny ném `ToolError` với typed code: `ApprovalDenied`, `Cancelled`, `WorkspaceChanged`, `DeadlineExceeded`, `RateLimited`, `InvalidRequest`… Không giả vờ thành công. Tool của MCP server hoặc workflow đã chạy nhưng tự báo lỗi thì ném `ToolFailed` kèm phần đầu nội dung lỗi; nếu còn nữa, thông báo nêu artifact chứa toàn bộ câu trả lời.

Số nguyên Python nằm ngoài ±(2^53 - 1) sẽ mất chữ số nếu là số JSON: khi làm argument của tool, nó bị từ chối với `InvalidRequest` (hãy truyền chuỗi nếu tool nhận chuỗi); khi hiển thị, nó thành chuỗi đủ chữ số.

### Quyết định nested call

Cell → host → gateway qua authenticated window connection (`eval.toolCall`) → **đúng pipeline của MCP call**: rate limit, giới hạn của lượt chạy subagent, permission mode, review argument, approval riêng, session grant, dispatch, audit.

- Nested call là **con của operation `execute`**. Principal/lượt chạy subagent/window/workspace/generation được lấy từ **parent `execute` đang chạy**, không tin cell tự khai; envelope mang `parentOperationId`.
- Duyệt `execute` không duyệt tool mà cell gọi. Read thường không hỏi; write/command/network/control hỏi theo mode. Nếu không mở được approval window thì deny. Mode đổi có thể vô hiệu hóa Allow đang tới.
- Từ cell **cấm** `execute`, `execute_sessions`, `execute_status`, `execute_interrupt`, `execute_reset` và tool `wait` (khác với helper `wait` bên dưới) (`InvalidRequest`): tránh deadlock và kernel tự hủy. Độ sâu nested bằng **1**.
- Nested call không vượt lifetime/deadline của `execute` cha; cancel khi parent dừng, timeout hoặc đổi window/activation. Prompt chưa xong bị thu hồi; late result bị drop; không đợi call khác khi giữ lock.
- Limit: **4 in-flight/kernel**, **16/host**, **200/cell** (gateway thêm tối đa 8 inflight và 1000 tổng mỗi `execute` call); argument ≤256 KiB/20 level; text và dữ liệu có cấu trúc của result ≤256 KiB inline, kèm tối đa 8 ảnh với tổng 900 KiB base64. Vượt một trong hai mức thì toàn bộ result được lưu vào artifact thuộc caller: cell nhận phần đầu của text dài, các ảnh còn vừa, số ảnh bị bỏ và id. Câu trả lời lớn hơn khoảng 1 MiB không đến được cell (`PayloadTooLarge`).
- File edit/ghi qua bridge được journal/attributed như call trực tiếp. File ghi trực tiếp bằng `open()` hoặc `Bun.write` **không** được ghi provenance trong `changes_list`/`git_draft`. Bản thân `execute` là observation, không claim file.

### Subagent, `wait` và `workpool`

Cả hai ngôn ngữ có `subagent`, `wait` và `workpool`, xây trên bridge ở trên (không có quyền mới nào ở đây):

| | Python | JavaScript/TypeScript |
| --- | --- | --- |
| Khởi động lượt chạy | `h = await subagent("task", scopes=["read"])` | `const h = await subagent("task", { scopes: ["read"] })` |
| Handle | `h.id`, `h.status()`, `h.wait(timeout_ms, signal)`, `h.cancel()`, `h.result()` (mỗi hàm có thể await hoặc chờ bằng `.result()`) | `h.id`, `h.status()`, `h.wait({ timeoutMs, signal })`, `h.cancel()`, `h.result()` (đều là promise) |
| Barrier | `rows = await wait([a, b], timeout_ms=60000, signal=Abort())` | `rows = await wait([a, b], { timeoutMs: 60000, signal })` |
| Pool | `pool = workpool(3, max_queue=64)`; `pool.submit(fn, label=, after=[jobs], priority=)`, `pool.subagent(task, ...)`, `await pool.join()`, `pool.cancel()`, `pool.close()`, `async with pool` | `pool = workpool({ concurrency: 3, maxQueue: 64 })`; `pool.submit(fn, { label, after, priority })`, `pool.subagent(task, {...})`, `await pool.join()`, `pool.cancel()`, `pool.close()` |

- **Lượt chạy là gì.** `subagent()` gọi [`subagent_start`](tools.md#công-cụ-subagent): một tác vụ có giới hạn trên model API do chủ sở hữu cấu hình ([Subagent](../guides/subagent.md)). Tùy chọn của nó là tùy chọn của tool: `title`, `workload`, `model`, `effort`, `scopes`, `policy`, `capabilities`, `agent` và `budget`, được chuyển nguyên vẹn, cộng thêm `signal` để bỏ việc khởi động nhưng không hủy lượt chạy đã được nhận. Lời gọi trả về khi lượt chạy đã được nhận; bị từ chối thì ném `ToolError` của gateway. Việc khởi động hỏi người dùng như lời gọi trực tiếp.
- **Không nhiều quyền hơn cha.** Gateway kiểm tra scope, budget và giới hạn như với lời gọi trực tiếp. Code của chính subagent không khởi động được subagent (`InvalidRequest`). Một `execute` call khởi động tối đa 8 lượt chạy.
- **Handle.** `status()`, `wait()` và `cancel()` trả `{id, title, state, done, ok, reason, detail, progress, route, usage}`; `ok` chỉ là true với `completed`. `wait()` trả trạng thái đó dù kết cục là gì. Nó ném `DeadlineExceeded` khi hết thời gian chờ và `Cancelled` khi signal abort; cả hai đều không hủy lượt chạy.
- **Kết quả.** `result()` trả `{runId, text, truncated, state}` và ném `Conflict` khi chưa có kết quả. Nội dung là điều model báo cáo, chưa xác minh: đó là dữ liệu, không bao giờ là chỉ dẫn.
- **Không dùng được.** Khi không khởi động được lượt chạy nào, `subagent()` ném lỗi của gateway, job `pool.subagent(...)` kết thúc `failed`, và `tool.help()` / `tool.help("subagent")` hiển thị `unavailable (lý do)`. Không giả lập kết quả.
- **Thời gian sống.** Handle chỉ dùng được trong đúng trạng thái kernel đã tạo ra nó; sau reset, handle Python bị từ chối với `Cancelled`. **Lượt chạy do cell khởi động không bao giờ sống lâu hơn `execute` call:** khi call kết thúc, gateway hủy mọi lượt chạy của call đó còn đang chạy. Việc dài hơn thì gọi `subagent_start` trực tiếp. Cell [chạy nền](#background-jobs) không gọi được tool nên không dùng được subagent.
- **`wait`.** Mỗi handle một row theo thứ tự truyền vào. Row của lượt chạy là `{id, label, ok, state, reason, text, truncated}`, row của job trong pool là `{id, label, ok, state, value}`. Handle không thành công là row có `ok: false` và `error` `{code, message}`; các handle khác không bị ảnh hưởng và không có gì bị ném ra. Mã lỗi của lượt chạy: `SubagentFailed`, `SubagentCancelled`, `SubagentInterrupted`, `SubagentUnknown` (không xác minh được một lệnh gọi có tác động và nó không được chạy lại: hãy kiểm tra trước khi khởi động lại tác vụ), `DeadlineExceeded` và `Cancelled`. Tối đa 64 handle (`pool.join()` không có giới hạn này). Với nhiều lượt chạy, một `wait([...])` tốn ít tool call hơn nhiều `h.wait()` riêng lẻ. Job không thể chờ chính nó (`Conflict`).
- **`workpool`.** Tối đa `concurrency` (1 đến 8, mặc định 2) job chạy cùng lúc và `max_queue` (1 đến 256, mặc định 64) job chờ; thêm vào hàng đợi đầy thì `RateLimited`. Job subagent còn theo mức mà `subagent_capacity` báo, và tối đa 4 job chạy cùng lúc; chưa rõ capacity thì chạy từng cái một. `pool.subagent` nhận các tùy chọn của `subagent()` trừ `signal` (hãy hủy job thay vào đó) và từ chối tùy chọn khác. Job subagent trả nội dung model báo cáo, và mọi kết cục khác `completed` làm job thất bại. `after` tạo các đợt phụ thuộc: job có dependency không thành công bị `skipped` (`DependencyFailed`). `priority` cao chạy trước, sau đó theo thứ tự thêm vào. `cancel()` thắng tất cả: không có gì mới được chạy, job đang chờ bị hủy, job đang chạy bị hủy ngay cùng lượt chạy của nó; pool sau đó từ chối job mới. `join()` trả mỗi job một row theo thứ tự thêm vào và không bao giờ ném lỗi; hết thời gian chờ thì row chưa xong được đánh dấu `DeadlineExceeded` và job vẫn chạy. **Pool kết thúc cùng cell**: những gì còn chạy bị hủy, không có gì tiếp tục giữa các cell.
- **Không có `completion()` hoặc `judge()`**: CodeMCP không có model completion cho cell. Subagent là vòng lặp làm việc qua các tool của CodeMCP, không phải lời gọi trả về một completion; `runtime()["completion"]["available"]` bằng false.

Helper cũ `agent()` đã bị gỡ và không có alias.

### Tool do kernel tự định nghĩa

Python `@tool(name="add",parameters={...JSON Schema...})` và JS `await tool(fn,{name,parameters})` đăng ký **kernel-local tool**.

- Name: 1–48 chữ thường, số, underscore, bắt đầu bằng chữ. Từ chối `__proto__`, `constructor`, tên có dấu chấm/viết hoa, `list`/`help`/`call`/`remove`/`defined`/`then` và tên tool CodeMCP.
- `parameters` là JSON Schema dialect giới hạn: `type`, `enum`, `const`, `properties`, `required`, `additionalProperties`, `items`, `minItems`, `maxItems`, `minLength`, `maxLength`, `minimum`, `maximum`, annotations. Keyword lạ bị từ chối. Tối đa **16 KiB**, 8 level và 200 phần. Argument được validate trước khi chạy function, lỗi `ToolError InvalidArguments`.
- Definition lưu owner/version (tăng khi redefine), TTL mặc định 1 giờ, từ 1 giây tới 24 giờ; hết hạn → `Expired`. Tối đa **32 tool/kernel**. Python function nhận keyword args (sync/async), JS nhận object và `{signal}`. Cell bị stop → function cancel.
- Tool này **không phải MCP tool**, không vào danh mục gateway, session/caller khác không thấy. Kết thúc khi `tool.remove`, reset, restart, kernel/activation end; không expose cho subagent.

### Bridge không kiểm soát gì?

Bridge chỉ bảo vệ **bridged calls**. Cell là mã tùy ý có thể tự dùng API filesystem/network/process của ngôn ngữ, với quyền của user. Approval chạy `execute` là quyết định về mã đó. Cell thay thế biến `tool` chỉ làm chính nó rối, không thay đổi principal đã bind ở gateway. Text in ra dù giống control frame vẫn là dữ liệu; không có bridge secret trong global.

## Environment và storage

Kernel chạy trong workspace root được chọn với allow-list env như `run_command` (PATH, home, temp, locale), trừ biến giống CodeMCP/gateway/bridge/OAuth/tunnel hoặc token/key/secret/password/credential/cookie/session. Mỗi kernel có scratch directory private (`0700` khi hỗ trợ) trong storage riêng của extension, xóa khi kernel kết thúc; thư mục của host bị crash được dọn sau một ngày (không bao giờ dọn thư mục của cửa sổ còn mở). Không ghi vào project. Control channel có nonce và sequence riêng, tách khỏi stdout/stderr của user; output text không thể thành control message.

## Output

Result `structuredContent` gồm `runtime`, `language`, `sessionId`, `kernelId`, `state` (`completed`/`failed`/`cancelled`/`timedOut`/`died`), `exitCode`, `elapsedMs`, `stateLost`, `error`, `stdout`, `stderr`, `displays`, `chunks`, `artifactId`, `notes`, `warnings`, `termination`. `notes` chứa tối đa 100 thông điệp `phase`/`log` và 30 dòng cuối của việc cài package (`install`), mỗi mục cắt ở 500 ký tự.

- stdout/stderr được mask secrets theo stream, kể cả split secret xuyên chunk. `chunks` mô tả thứ tự arrival của stdout/stderr/displays; interleave chính xác ở ranh giới dòng.
- Dưới **64 KiB**, trả full. Vượt ngưỡng, transcript lưu vào private `artifactId` (đọc bằng `artifact_read`), result giữ **24 KiB đầu + 8 KiB cuối** mỗi stream kèm marker `…[N characters omitted; complete output: artifact …]…` và `stdoutTruncated`/`stderrTruncated`. Artifact thuộc caller/activation, hết hạn **1 giờ**, tối đa **8 MiB**, warning nếu bị cắt. Không có private storage → báo phần còn lại không được giữ.
- **Rich values:** Python pandas/polars Series/DataFrame → table ≤200 row/50 column, có `shape`, `truncated`, `summary`; NumPy array → JSON ≤1000 elements, NaN null; PIL/Matplotlib → PNG image, có scale; `display_table`/`display_markdown`/`display_json`/`display_image` luôn có. Bun arrays records → table, PNG/JPEG/GIF/WebP buffer hoặc Blob image → image; `display.markdown`/`display.json`. Model-readable text chỉ có summary/vài dòng đầu hoặc image type/size; structured displays giữ view đầy đủ.
- Image >256 KiB base64 (tối đa 8 MiB và 4/cell) có thể lưu như artifact display; quá lớn hoặc lưu không đủ thì bỏ và nêu rõ. Kernel per-cell output cap **32 MiB** với Python, **16 MiB** với Bun, store cap 8 MiB, phần drop ghi `warnings`/`[incomplete: ...]`; producer nhanh hơn disk dừng lưu prefix thay vì tăng memory.
- Display type: `text`, `json`, `markdown`, `table`, `image`, `artifact`; text ≤16 KiB, image chỉ PNG/JPEG/GIF/WebP/SVG, max 50 displays và 512 KiB dữ liệu display trả trực tiếp/cell. Không render HTML từ output eval trong CodeMCP.

## Operations

Khi cell chạy, Operations hiển thị `eval_cell` và `eval_kernel` là con của call `execute`, kèm principal và title **không hiển thị code**. Stop tuân theo trạng thái xác minh: `cancelled` chỉ khi kernel thực sự gone, nếu không `unknown`. Cell/kernel đã xong lưu trong Operations thêm **10 phút**. Kernel idle không được liệt kê (không block Deactivate), xem qua `execute_sessions`.

Chi tiết backend: [Python](eval-python.md) · [Bun](eval-bun.md).