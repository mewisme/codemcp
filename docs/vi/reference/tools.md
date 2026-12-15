# Danh mục công cụ, approval và mô hình bảo mật

**Ngôn ngữ:** [English](../../reference/tools.md) · **Tiếng Việt**.

Tên, schema và category được khai báo **một lần** tại `crates/gateway/src/tools.rs`. Workspace host `extensions/codemcp/src/workspace/catalog.ts` triển khai đúng danh sách đó; test từ chối chênh lệch. Tool không được công bố **không tồn tại**; CodeMCP không báo thành công nếu không thực hiện công việc.

## Catalogue

| Tool | Nhóm | Xác nhận | Ghi chú |
| --- | --- | --- | --- |
| `workspace_info` | read | no | Roots, Trust, remote, generation; hoạt động kể cả khi workspace chưa Trust. |
| `read_file` | read | no | Ưu tiên editor buffer chưa lưu; `version` của file đang mở, `revision`, `lineCount`, line range, phân trang và `outline` tùy chọn. |
| `list_files` | read | no | Glob qua `findFiles` của editor; loại `node_modules` và folder VCS. |
| `search_text` | read | no | Tìm literal/regex, gồm buffer chưa lưu; bỏ file binary và file >1 MiB. |
| `get_diagnostics` | read | no | Diagnostics từ `languages.getDiagnostics`, chỉ trong workspace roots. |
| `find_symbols`, `go_to_definition`, `find_references`, `find_implementations` | read | no | Language providers của editor; đếm location ngoài roots nhưng không trả nội dung. |
| `document_symbols`, `hover`, `code_actions` | read | no | Language provider; hover tối đa 4000 ký tự; outline fallback sang grammar có sẵn (`ast:<language>`); chỉ liệt kê code action, **không áp dụng**. |
| `ast_search` | read | no | Tìm cấu trúc với metavariable `$A`/`$$A` trên 57 ngôn ngữ (18 builtin, 39 tải theo yêu cầu), gồm buffer chưa lưu; file thiếu grammar ở `missingGrammars`, đếm file lỗi cú pháp. |
| `ast_grammars` | read | no | Trạng thái grammar `linked`, `installed`, `notInstalled`, `invalid` (checksum không khớp); không tự tải. |
| `ast_grammar_install` | network | yes | Tải một grammar Wasm phiên bản đã pin từ `stencil-hq/wasm-grammars` vào private storage, xác minh size/SHA-256, cài nguyên tử; cần `codemcp.ast.downloadGrammars` và approval; không gửi dữ liệu project. |
| `git_status`, `git_diff`, `git_log` | read | no | Git read-only với option cố định; không pager/external diff/textconv; validate pathspec sau `--`. |
| `git_hunks` | read | no | Hunk và file thay đổi với ID ổn định theo HEAD/index/staged, file untracked, đường dẫn do user stage và snapshot repo; rename được xem như delete + add. |
| `git_show` | read | no | Hiển thị commit và patch có giới hạn; không chấp nhận revision giống Git option. |
| `git_conflicts`, `git_resolve_preview` | read | no | Liệt kê conflict/ba phía; preview giải quyết một region thành edit proposal, `edit_apply` chỉ thay region đó, không chạm các region/file khác. |
| `git_draft` | read | no | Draft tạm các hunk chưa commit theo provenance `own`/`other`/`review`/`unattributed`; mặc định chỉ chọn own hunk đã lưu, unstaged, không credential. `acceptUnverified` để chọn review/unattributed, không bao giờ chọn của caller khác. HEAD/branch/index/file đổi → stale; không stage/commit. |
| `artifact_read` | read | no | Đọc từng trang tối đa 64 KiB masked output của run dài (có `artifactId`), đến `eof`; inline ≤256 KiB không lưu. Private store cap 8 MiB/output, 50 output, 64 MiB tổng, TTL 1 giờ hoặc hết activation. Foreign/expired/unknown ID bị từ chối như nhau. |
| `changes_list` | read | no | Liệt kê edit do caller này thực hiện trong activation: operation, tool, before/after revision, thêm/xóa dòng, unsaved, evidence `verified` hoặc `observed`; không trả source text/đổi của caller khác. |
| `git_commit_plan` | read | no | Kiểm tra kế hoạch commit: message phù hợp thay đổi, hunk tồn tại, không claim file trùng/credential/build output/local state, không lấy staged của user trừ `includeStaged`, đúng dependency, không detached/merging. `draftId` + `message` tạo plan từ draft. Không stage. |
| `git_commit_apply` | write | per permission mode (asked in Ask for Approval and Auto Execute, automatic in Trusted Workspace and Full Control, denied in Read Only) | Tạo commit qua alternate index khởi đầu từ HEAD, **không đụng user index/staged**, recheck HEAD/branch/index cho từng commit, chạy hooks, verify parents và paths; báo commit nào đã tạo khi dừng; không push/amend/reset/retry/switch. |
| `edit_file` | write | yes | Edit exact-match dưới dạng một `WorkspaceEdit`; `expectedVersion` từ chối stale; `save` tùy chọn. |
| `edit_lines` | write | yes | Sửa theo anchor `LINE#HASH` lấy qua `read_file anchors`; anchor cũ khiến toàn bộ edit bị từ chối và trả anchor mới; giữ CRLF/newline, có `expectedRevision`/`expectedVersion`, dùng editor API. |
| `lsp_rename`, `ast_rewrite` | read | no | Chỉ preview: trả proposal gồm file, số edit, unified diff; chưa thay đổi gì. |
| `edit_apply` | write | yes, every time | Áp dụng proposal nguyên tử toàn bộ qua editor; từ chối nếu file hoặc buffer đổi sau preview, caller/activation khác; proposal hết hạn 10 phút. |
| `write_file` | write | yes | Tạo file hoặc ghi đè khi `overwrite`; file đang mở tôn trọng `expectedVersion`. |
| `delete_path` | write | yes | File chuyển vào Trash khi host hỗ trợ; folder bị xóa vĩnh viễn; folder không trống cần `recursive` và prompt nêu rủi ro. |
| `rename_path` | write | yes | Đổi tên trong cùng root; đích chưa được tồn tại. |
| `process_start` | execute | yes | Chạy command nền trong terminal CodeMCP nhìn thấy, trả `processId` ngay; review/grant exact command giống `run_command`; tối đa 8 process. |
| `process_status`, `process_output`, `process_list` | read | no | Trạng thái `running/exited/timed_out/cancelled/unknown` và exit code; output theo absolute offset (giữ cuối 512 KiB, masked); chỉ caller/activation sở hữu xem được. |
| `process_cancel` | control | no | Stop cả process tree; `cancel` chuyển từ requested/signal sent thành confirmed khi process exit, hoặc unknown nếu không xác minh được. |
| `test_discover` | read | no | Phát hiện entry point test npm/cargo/go/pytest qua file project; không thực thi. |
| `test_run` | execute | yes | Chạy test command; dùng file report JUnit/TAP chỉ khi run này tạo ra nó; report cũ/thiếu/sai/không parse được sẽ được chỉ ra; fallback exit status; hỗ trợ `wait:false` và `rerunOf`. |
| `test_status`, `test_failures` | read | no | Trạng thái test, số lượng, nguồn result; case failed hoặc output tail nếu không có report. |
| `test_cancel` | control | no | Cancel với cùng trạng thái như `process_cancel`. |
| `debug_sessions`, `debug_breakpoints` | read | no | VS Code public Debug API: danh sách session kèm origin, quyền điều khiển của caller, adapter capabilities; breakpoints trong roots. |
| `debug_launch` | execute | yes, every time | Start debug session theo tên `launch.json` hoặc inline config; luôn approval và hiển thị full config. |
| `debug_adopt` | control | yes, every time | Cho phép caller điều khiển một debug session do user start; gắn một caller/activation; nếu chưa adopt thì từ chối. |
| `debug_control`, `debug_inspect` | control, read | control: yes (grantable per session) | Continue/pause/step/terminate; kiểm tra thread/stack/scope/variable có masking và limit; adapter từ chối → unsupported. |
| `debug_evaluate` | execute | yes, every time | Evaluate expression trong debuggee, **có thể làm đổi trạng thái chương trình**. |
| `debug_breakpoint_add`, `debug_breakpoint_remove` | control | yes | Chỉ remove breakpoint caller này tạo; không đặt breakpoint vào credential file. |
| `skill_list`, `skill_read` | read | no | Skill precedence và progressive disclosure theo [Skills](../guides/memory-and-skills.md). |
| `project_context` | read | no | Ghép context có provenance, budget và masking từ nguồn editor. |
| `memory_search`, `memory_list` | read | no | Memory riêng theo workspace với provenance. |
| `memory_save`, `memory_update`, `memory_delete` | write | yes | Memory được MCP ghi luôn là **assistant claim chưa được user xác minh**. |
| `run_command` | execute | yes | Chạy lệnh trong terminal `CodeMCP:` hiển thị, exit code thật; timeout/cancel kill process tree. |
| `eval` | execute | yes | **Chạy mã tùy ý, không sandbox**: Python (`py`) hoặc Bun (`js`/`ts`) cell có trạng thái. Approval hiển thị runtime và **code đầy đủ**, không hiển thị đủ thì refuse; mỗi nested tool qua bridge/approval riêng, cell không gọi `eval` lồng nhau ([Eval](eval.md)). |
| `eval_sessions`, `eval_status` | read | no | Kernel của caller, trạng thái/version/limit mỗi runtime, và background job theo `jobId`. |
| `eval_interrupt`, `eval_reset` | control | no | Dừng cell/background job hoặc reset globals của session thuộc caller; không hỏi khi dừng việc mình; báo `ended/killed/survivors/unknown`. |

Các nhóm chưa liệt kê trong catalogue trên: agent/task, browser, tool mạng và skill installer. Những nhóm có tool riêng được mô tả phía dưới.
## Luồng approval

Tool có tác dụng phụ (`write`, `execute`, `network`, `control`) tuân theo **permission mode** của workspace (mặc định **Ask for Approval**, xem [Operations](../guides/permissions-and-operations.md)). `ask` mở prompt trong cửa sổ giữ active workspace; `auto` chạy không hỏi; `deny` chặn trước khi chạy. Read không hỏi. Mode chỉ quyết định **bước approval**; sign-in, scopes, Workspace Trust, owner, schema, review, rate limit và audit vẫn áp dụng. Dừng tài nguyên của chính mình không cần prompt.

| Mode | Read | Write | Execute | Network | Control |
| --- | --- | --- | --- | --- | --- |
| Read Only | allow | deny | deny | deny | deny |
| Ask for Approval (mặc định) | allow | ask | ask | ask | ask |
| Auto Execute | allow | ask | auto | ask | ask |
| Trusted Workspace | allow | auto | auto | ask | ask |
| Full Control | allow | auto | auto | auto | auto |

Khi mode yêu cầu `ask`:

- Gateway tạo prompt với action/category, **principal và ingress** (`local-http`/`openai-tunnel`/`cloudflare-*`), workspace/remote host, path/command chính xác và **SHA-256 fingerprint** của principal, tool, canonical arguments, workspace identity, generation và operation ID.
- Window phải gửi lại đúng `approvalId` và fingerprint; sai lệch (nội dung lệnh thay đổi, prompt khác) → Deny.
- Lựa chọn: **Allow once**, **Allow for session** (cùng principal, tool, workspace/generation; handoff kết thúc grant, `run_command` chỉ cùng command chính xác), hoặc **Deny/dismiss**. Grant tự hết hạn sau 1 giờ.
- **Fail closed**: thiếu UI/window mất kết nối, timeout mặc định 120 giây, câu trả lời sai, untrusted workspace, deadline hết, generation đổi trong khi hỏi → Deny; câu trả lời muộn không đến host.
- Prompt đơn giản có thể dùng Quick Pick; prompt có diff/plan/argument dài mở trang chi tiết CSP nghiêm ngặt do extension host kiểm soát và hiển thị toàn bộ text. Nếu nội dung bị thiếu/cắt hoặc lớn hơn **512 KiB**, phải từ chối. Các prompt xếp hàng từng cửa sổ; sidebar/Control Center hiển thị số yêu cầu chờ.
- Host cuối cùng recheck window, workspace identity và generation trước khi chạy; đổi lease sẽ hủy call.

## Các cơ chế bảo vệ khác

- **Scopes:** mỗi credential chỉ dùng những category được cấp; Named Tunnel có `scopes`, Quick chỉ `read`. Tool ngoài scope không liệt kê/gọi được.
- **Rate limits** theo principal: read burst 60 / 30 mỗi giây; write/execute burst 10 / 2 mỗi giây.
- **Call history:** **Control Center → Tools & Data → Activity** hoặc **CodeMCP: Show Live Activity Log** ghi input/result thực trả, masking/withholding secrets, outcome approval kể cả `auto`, mode, error, timing. Riêng tư với user, MCP client không đọc được. Xem [Activity](../guides/activity-and-call-history.md). `audit.list` metadata-only cũ giữ để tương thích.
- **Workspace Trust:** chỉ `workspace_info` được phép khi workspace chưa trusted.
- **Path containment:** chỉ relative path; từ chối absolute, URI, `..`, backslash, encoded separator, control character và Windows device name. Canonical containment ngăn symlink/junction thoát root, kể cả target chưa tồn tại.

## Thực thi command

`run_command` spawn **managed child process** với I/O mirror đến `Pseudoterminal` đang hiển thị. Không dùng VS Code shell integration: PowerShell integration không đảm bảo exit code chính xác khi thất bại, `sendText` không báo completion. Managed process cho exit status thật, captured output và process tree kill được trên mọi platform.

Environment là allow-list, không inherit biến giống `*_KEY`/`*_TOKEN`; output masking token pattern và secret-looking environment của editor. Inline output giữ **224 KiB đầu + 32 KiB cuối**.

- `shell` chọn `native` (mặc định), `embedded` hoặc `auto` (= native); embedded dùng Rust Bash engine trong worker riêng ([Shell Engine](../development/shell-engine.md)). Engine hiển thị trên approval và thuộc argument được duyệt.
- `outputMode` = `auto`/`raw`/`optimized` và `maxOutputTokens` chỉ rút gọn **text kết quả** của command đơn giản nhận diện được; **không thay lệnh thực thi, exit code hay terminal**. Output piped/compound/structured/binary/truncated được giữ, object `output` giải thích filter đã áp dụng.
- Remote disconnect khi lệnh chạy → outcome **unknown/interrupted**, không báo success, không replay.
- Windows kill tree bằng `taskkill /T /F` và verify PID + creation time của descendants đã được liệt kê trước kill; retry survivor, không kill process không phải descendant. Unix gửi `SIGKILL` đến process group và kiểm tra không còn. `termination.outcome` phân biệt `gone`/`survivors`/`unknown`, `confirmed` chỉ khi `gone`.

## Giới hạn đã biết

- Symlink check và dùng file xảy ra ở hai bước, link thay đổi giữa chúng vẫn có race.
- **Không có OS sandbox:** command đã duyệt chạy với quyền của user.
- `find_references` luôn gồm cả declaration vì provider không có option tắt.
- Approval được test unit/gateway với window double; real editor visual test `integration-tests/visual/operations.mjs` kiểm thử Deny và fake message không quyết định được; production host suites dùng test hook không có ở production.
- Không có Remote SSH để xác minh; Remote WSL (VS Code + Debian) đã chạy tool qua bridge.

Debug tool chỉ dùng `vscode.debug` và `DebugSession.customRequest`, không gọi editor internals. Session do CodeMCP mở kết thúc khi workspace active đổi; session user tự mở không bị stop. Adapter support khác nhau theo ngôn ngữ: host suite dùng DAP fixture để test launch, breakpoint, stack, variables, evaluate, stepping, adopt, termination, không khẳng định trên mọi debug adapter thật.

Commit tool gọi Git bằng argv (không qua shell string), dùng Git tuyệt đối, không filter drivers/prompts; hooks là của user và vẫn chạy (không thêm `--no-verify`). Post-commit verification phát hiện hook thay nội dung. `independentlyTested` trong result **luôn false**: linked test run chỉ đo working tree, không chứng minh từng commit độc lập pass.

## Chat task: typed result và revival

- `agent_spawn` tạo browser chat task cho backend `chatgpt-web` hoặc `claude-web`, hỗ trợ `outputSchema` (JSON Schema). Người dùng được yêu cầu phản hồi **chỉ một JSON value**, reply sai schema làm task thất bại và giữ raw text; reply hợp lệ trả `resultJson`. `automation:"unattended"` không biến chat task thành tự động: nó khởi động một managed agent trên backend owner đã bật (bên dưới). Reply là **untrusted data** ([Chat tasks](../guides/chat-tasks-and-managed-agents.md)).
- `agent_revive` tạo **conversation mới** cho task failed/interrupted/uncertain trong activation hiện tại, không replay prompt cũ; attempt cũ bị supersede không thể đổi task state.
- `review_assist` (tham số `backend`, `provider` là bí danh đã lỗi thời) tạo chat task để user tự gửi masked diff vào private chat và dán findings về; CodeMCP không tự gửi.

## Công cụ dành cho managed child và parent

Managed agent được tạo bằng `agent_spawn {automation:"unattended",prompt,...}`, cần một backend mà owner đã bật ([Agent backends](../guides/agent-backends.md)); khi không bật backend nào, hoặc backend được yêu cầu tắt/chưa sẵn sàng, spawn bị từ chối kèm lý do. Đây là action `control`, approval hiển thị prompt đầy đủ và nhãn **AUTONOMOUS**, không cho grant session. Các tham số, ngoài tham số của chat task:

| Tham số | Ý nghĩa |
| --- | --- |
| `backend` | backend: `chatgpt-web`, `claude-web`, `gemini-web` hoặc `model-api`. `provider` là bí danh đã lỗi thời, còn được chấp nhận thêm một bản phát hành; gửi cả hai với giá trị khác nhau thì bị từ chối. Bỏ trống: backend đã bật đầu tiên của thứ tự định tuyến của owner mà trần scope bao phủ `scopes`, các backend đã bật còn lại là failover theo thứ tự đó, mỗi backend một attempt. Có chỉ định: chỉ backend đó, trừ khi owner bật `routingSpillover` |
| `scopes` | tập con `read`, `write`, `execute`, `network` của chính bạn; mặc định `read`; không bao giờ delegate `control` |
| `policy` | hạn chế agent ngoài scope suốt đời nó, thực thi trên mọi lời gọi: `tools.allow` / `tools.deny` (tên tool) và `paths.read` / `paths.write` / `paths.deny` (glob kiểu gitignore tính từ gốc workspace; deny luôn thắng). Khi đã đặt `paths`, tool không thể bó vào đường dẫn (lệnh, process, test, debug, trình duyệt) bị từ chối. Policy của child là policy của chính nó thu hẹp bởi parent |
| `model`, `effort`, `workload`, `budget` | điều hướng agent `model-api`: `model` (một id, hoặc `endpoint/model`), `effort`, `workload` (`light`, `coding`, `reasoning`, `multimodal`) và `budget` (`maxTurns`, `maxToolCalls`, `maxTokens`, `maxWallSeconds`, trong giới hạn cứng). Backend khác bỏ qua |
| `timeoutMs`, `parentId`, `idempotencyKey`, `outputSchema` | như chat task |

Bốn tool dưới đây xử lý trong **gateway**, chỉ cho child session:

| Tool | Category | Approval | Ghi chú |
| --- | --- | --- | --- |
| `agent_claim` (`agentId`, `claimToken`) | read | no | Bind **MCP session này** với agent bằng atomic compare-and-consume; stateless request bị từ chối; mọi lỗi đều `claim rejected` |
| `agent_checkpoint` (`text` ≤8192 B, `ifRevision?`) | read | no | Child thay checkpoint recovery cho attempt thay thế; chỉ là lời nhắc tư vấn |
| `agent_reasoning` (`text` ≤512 B) | read | no | Child gửi một dòng tiến trình, có redaction |
| `agent_complete` (`status` completed/partial/blocked/cancelled, `summary` ≤1024 B, `resultMarkdown` ≤64 KiB; alias `result_markdown`) | read | no | Một kết quả có thẩm quyền của turn do child tự xác nhận (`child-attested`); repeat y hệt idempotent, repeat khác bị từ chối. Summary trống hoặc `completed` thiếu resultMarkdown bị từ chối, không ghi |

Parent `agent_get`/`agent_wait`/`agent_send`/`agent_cancel` khi ID bắt đầu `magent-` chuyển tới managed manager, ID khác tới chat-task engine. `agent_list` thêm `managedAgents`, với `tree:true` còn `managedTree`. `agent_revive` không áp dụng managed ID. `agent_get` còn `parent` và `children`. Result có `status`/`summary`/`resultMarkdown`/`provenance:"child-attested"`/`resultHistory`, trong khi `lastVisibleReply` chỉ là text untrusted của trang, **không phải result**.

`agent_spawn` và `agent_send` có MCP Tasks handle nếu client khai báo extension: task ID `<agentId>.<turn>`, `tasks/cancel` fence-first giống `agent_cancel`, handle từ turn cũ chỉ có thể đọc.

| Tool | Category | Approval | Ghi chú |
| --- | --- | --- | --- |
| `agent_fanout` (`mode?` off/auto/conservative/aggressive/reset, `tasks?` ≤16 object có `id/title/reads/writes/workload`) | read | no | Chỉ parent, child bị từ chối. Trả advice về effective capacity, `batches`/`conflicts`/`reasons` và `routes` (với từng task: backend mà spawn unattended sẽ chạy và attempt thất bại sẽ đi đâu tiếp), không spawn, không mở rộng quyền, không tạo grandchild. Override tạm theo principal/workspace, mất sau restart. `off` chỉ tắt lời khuyên, không ẩn tool |

### Child đã bind được gọi gì?

Một bảng `managed_authority.rs` trong gateway phân loại **mọi** tool và test xác nhận đầy đủ; bound session không còn active không được gọi bất kỳ tool nào.

**Được phép nếu category nằm trong delegated scopes:** `workspace_info`, `read_file`, `list_files`, `search_text`, `get_diagnostics`, `find_symbols`, `go_to_definition`, `find_references`, `find_implementations`, `document_symbols`, `hover`, `code_actions`, `ast_search`, `ast_grammars`, `git_status`, `git_diff`, `git_log`, `git_hunks`, `git_show`, `git_conflicts`, `git_resolve_preview`, `changes_list`, `artifact_read`, `edit_file`, `edit_lines`, `edit_apply`, `lsp_rename`, `ast_rewrite`, `write_file`, `delete_path`, `rename_path`, `run_command`, `eval`, `eval_sessions`, `eval_status`, `process_start`, `process_status`, `process_output`, `process_list`, `test_discover`, `test_run`, `test_status`, `test_failures`, `skill_list`, `skill_read`, `project_context`, `memory_search`, `memory_list`, `resource_read` (không `codemcp://agents/...`), `resource_list`, `review_diff`, `review_commit`, `review_branch`, `review_status`.

**Không bao giờ delegate:** các `agent_*` khác, `browser_*`, `review_assist`, `review_import`, `memory_save/update/delete`, `git_commit_plan/apply`, `debug_*`, `experiment_*`, `ast_grammar_install`, `process_cancel`, `test_cancel`, `eval_interrupt`, `eval_reset` và mọi tool category `control`.

Gateway kiểm tra workspace/generation trùng agent trước dispatch; envelope có `agentId` và `attemptGeneration`; effectful call hỏi owner như thường và prompt hiển thị agent.

## Revision, incremental context và resource references

- `skill_list`/`skill_read` có SKILL.md revision; `skill_read` với `expectedRevision` cũ vẫn trả nhưng `outdated:true`. Precedence: project roots trước personal, `.github` > `.claude` > `.agents`, bản bị che liệt kê trong `shadows`.
- `memory_update`/`memory_delete` nhận `expectedRevision`; revision cũ → `Conflict`, không thay đổi.
- `project_context` chứa `digest` cho từng source, result có `revision`. `mode:"manifest"` chỉ trả digest; `mode:"delta"` + `known` chỉ trả phần đổi, phần còn lại ở `unchanged`. Editor/diagnostic không cache nên unsaved buffer xuất hiện ngay trong delta.
- `resource_read` đọc `codemcp://` (skills, memory, agents, processes/output, proposals/plans, Git, changes, artifacts, workspace, capabilities, help) theo trang UTF-8 kèm MIME và checksum. `offset`/`maxBytes`/`expectedChecksum` bảo đảm không trộn version; đổi revision → `Conflict` không page. URI chỉ là tên, không cấp capability hoặc tự chọn tool. Đọc theo tool read-only cố định với owner/root/activation checks ([Resources](resources.md)). `resource_list` chỉ liệt kê shape.

## Reviews

`review_diff`/`review_commit`/`review_branch` snapshot diff và tạo `reviewId` với **static-only findings**: conflict marker, text/credential file nhạy cảm, local-state file, `debugger;` còn sót và editor diagnostics trên dòng thêm. Finding xếp **P0–P3**, có confidence/location/evidence; text giống credential được mask.

`review_assist` (luôn hỏi) tạo tối đa **4 reviewer agent** qua masked diff để review read-only. Nếu không có backend agent → lỗi, không bịa review. `review_status` thu kết quả, loại finding không nằm trên dòng thêm trong diff, gộp duplicate (giữ severity cao nhất), recheck với file hiện tại (dòng đã sửa → `stale`, không tính). Status `pending`, `blocking` (P0/P1 còn hiệu lực), `incomplete` (reviewer fail), `attention` (P2), `clean` và mode `static-only/model-assisted`. Fix được chuyển thành edit proposal **chỉ** nếu text match đúng một lần; apply riêng qua `edit_apply`.

`review_import` nhận SARIF 2.1.0, đánh dấu imported/unverified và bỏ vị trí ngoài workspace. Review lưu RAM tối đa **1 giờ**, thuộc caller/activation.

## Experiments

`experiment_prepare` (có approval) định nghĩa phép đo: command, metric name, chiều tốt hơn, số run, warm-up, timeout/run, allow-list đường dẫn patch. Tạo **copy riêng** gồm HEAD và thay đổi uncommitted/untracked trong private extension storage; **không đụng branch/index/file của user**. Metadata `.git/worktrees` có entry khi copy tồn tại. Command phải in `METRIC <name>=<number>`.

`experiment_run` (luôn approval; prompt hiển thị full patch ≤6000 ký tự) khôi phục copy về baseline, áp dụng unified diff tùy chọn chỉ vào path được phép, non-credential, nguyên tử, rồi chạy command background từng process với hard timeout; poll bằng `experiment_results`. Run timeout, exit nonzero hoặc thiếu metric làm label fail; không so sánh label incomplete.

`experiment_compare` báo median, mean, standard deviation, range và % thay đổi. Chỉ nói `improved`/`regressed` nếu thay đổi vượt **2 lần standard deviation lớn hơn**, range không overlap, variance vừa phải và ≥3 sample; còn lại `inconclusive` và lý do. Đây chỉ là screening rule **trên một máy**, không phải significance test. Result có fingerprint môi trường: platform, CPU, memory, Node, load.

`experiment_cancel` kill process tree; `discard:true` xóa copy. Tối đa **6 experiment**, **120 sample/experiment**, TTL **24 giờ**; hết khi active workspace đổi. Không có self-prompting loop: agent/caller đề xuất patch, host **chỉ đo**.

## Không cung cấp

Không có OS-level computer automation trong build này. `eval` là **arbitrary code không sandbox** ([Eval](eval.md)); chưa có runtime đảm bảo containment/quota trên mọi platform hỗ trợ nên API ngôn ngữ trong cell chỉ được bảo vệ bởi quyết định approval `eval`. Browser automation nằm trong browser tools; không cung cấp web search hoặc page reading ngoài các tool browser.
