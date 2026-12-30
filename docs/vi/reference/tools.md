# Danh mục công cụ, approval và mô hình bảo mật

**Ngôn ngữ:** [English](../../reference/tools.md) · **Tiếng Việt**.

Tên, schema và category được khai báo **một lần** tại `crates/gateway/src/tools.rs`. Workspace host `extensions/codemcp/src/workspace/catalog.ts` triển khai đúng danh sách đó; test từ chối chênh lệch. Tool không được công bố **không tồn tại**; CodeMCP không báo thành công nếu không thực hiện công việc.

## Catalogue

Đây là danh mục công cụ gốc. Mặc định gateway chạy ở [code mode](mcp-modes.md): client MCP chỉ thấy `search` (tra cứu chỉ đọc
trên danh mục này) và `execute` (chạy code, hoặc gọi một công cụ dưới đây với `action: "call"`). Ở direct mode mọi công cụ dưới
đây đều công khai. Trong cả hai, quy tắc approval, category và scope áp dụng cho công cụ được gọi.

| Tool | Nhóm | Xác nhận | Ghi chú |
| --- | --- | --- | --- |
| `workspace_info` | read | no | Roots, Trust, remote, generation; hoạt động kể cả khi workspace chưa Trust. |
| `read_file` | read | no | Ưu tiên editor buffer chưa lưu; `version` của file đang mở; file đang mở không có thay đổi chưa lưu nhưng cũ hơn trên đĩa thì đọc từ đĩa; `revision` (tính trên nội dung không gồm BOM, giống nhau khi file mở hay đóng), `lineCount`, `lossy` khi file không phải UTF-8, line range, phân trang và `outline` tùy chọn; mỗi lần gọi trả tối đa 512 KiB, ít hơn khi nội dung cần nhiều ký tự escape hoặc anchor. |
| `list_files` | read | no | Glob qua `findFiles` của editor; loại `node_modules` và folder VCS. |
| `search_text` | read | no | Tìm literal/regex theo từng dòng (từ chối query literal có xuống dòng), gồm buffer chưa lưu; bỏ file binary và file >1 MiB; `filesTruncated` khi glob có nhiều hơn 5000 file được tìm. |
| `get_diagnostics` | read | no | Diagnostics từ `languages.getDiagnostics`, chỉ trong workspace roots. |
| `problem_trace` | read | no | Một lỗi kèm code, definitions, references, diff chưa commit và người sửa dòng gần nhất. Truyền `id` (từ prompt đã sao chép), hoặc `path` + `line`, hoặc để trống để liệt kê; `stillPresent` cho biết editor còn báo lỗi không; phần không đọc được nằm trong `missing`. Frame có đường dẫn không phải là file sẽ được khớp với file duy nhất cùng tên trong workspace (frame JVM khớp thêm theo package) và đánh dấu `matched: "name"`; có hai ứng viên thì không khớp. |
| `find_symbols`, `go_to_definition`, `find_references`, `find_implementations` | read | no | Language providers của editor; đếm location ngoài roots nhưng không trả nội dung. |
| `document_symbols`, `hover`, `code_actions` | read | no | Language provider; hover tối đa 4000 ký tự; outline fallback sang grammar có sẵn (`ast:<language>`), liệt kê cả khai báo trong include guard, namespace và module; chỉ liệt kê code action, **không áp dụng**. |
| `ast_search` | read | no | Tìm cấu trúc với metavariable `$A`/`$$A` trên 57 ngôn ngữ (18 builtin, 39 tải theo yêu cầu), gồm buffer chưa lưu; file thiếu grammar ở `missingGrammars`, đếm file lỗi cú pháp; `filesTruncated` khi glob có nhiều hơn 2000 file được tìm. |
| `ast_grammars` | read | no | Trạng thái grammar `linked`, `installed`, `notInstalled`, `invalid` (checksum không khớp); không tự tải. |
| `ast_grammar_install` | network | yes | Tải một grammar Wasm phiên bản đã pin từ `stencil-hq/wasm-grammars` vào private storage, xác minh size/SHA-256, cài nguyên tử; cần `codemcp.ast.downloadGrammars` và approval; không gửi dữ liệu project. |
| `git_status`, `git_diff`, `git_log` | read | no | Git read-only với option cố định; không pager/external diff/textconv; validate pathspec sau `--`. Khi workspace là một thư mục trong repository lớn hơn, chỉ hiển thị thư mục đó với đường dẫn tương đối theo nó. `git_diff` nêu tên file credential đã đổi trong `withheld` mà không hiện nội dung, và che text giống secret. |
| `git_hunks` | read | no | Hunk và file thay đổi với ID ổn định theo HEAD/index/staged, file untracked, đường dẫn do user stage, file còn nội dung chưa lưu trong editor (`unsaved`, không nằm trong diff) và snapshot repo; rename được xem như delete + add. File có tên mà tool không nhận được vẫn được liệt kê với `selectable: false`. Chỉ nêu tên 500 file untracked đầu tiên, `untrackedTotal` là tổng số. |
| `git_show` | read | no | Hiển thị commit và patch có giới hạn; không chấp nhận revision giống Git option, khoảng revision hoặc id không phải commit. File credential chỉ được nêu tên trong `withheld`, text giống secret bị che. |
| `git_conflicts`, `git_resolve_preview` | read | no | Liệt kê conflict với loại (cả hai cùng sửa, cùng thêm, một phía thêm hoặc xóa, cả hai cùng xóa) và ba phía; preview giải quyết một region thành edit proposal, `edit_apply` chỉ thay region đó, không chạm các region/file khác. |
| `git_draft` | read | no | Draft tạm các hunk chưa commit theo provenance `own`/`other`/`review`/`unattributed`; mặc định chỉ chọn own hunk đã lưu, unstaged, không credential. `acceptUnverified` để chọn review/unattributed, không bao giờ chọn của caller khác. HEAD/branch/index hoặc file có thể commit thay đổi → stale. Tối đa 300 file, `filesOmitted` là số file bị bỏ ngoài. Không ghi vào repository, không stage/commit. |
| `artifact_read` | read | no | Đọc từng trang tối đa 64 KiB masked output của run dài (có `artifactId`), đến `eof`; inline ≤256 KiB không lưu. Private store cap 8 MiB/output, 50 output, 64 MiB tổng, TTL 1 giờ hoặc hết activation. Foreign/expired/unknown ID bị từ chối như nhau. |
| `changes_list` | read | no | Liệt kê edit do caller này thực hiện trong activation: operation, tool, before/after revision, thêm/xóa dòng, unsaved, evidence `verified` hoặc `observed`; file nhị phân và thư mục được liệt kê không kèm revision và số dòng; không trả source text/đổi của caller khác. |
| `git_commit_plan` | read | no | Kiểm tra kế hoạch commit: message phù hợp thay đổi, hunk tồn tại, không claim file trùng/credential/build output/local state, không lấy staged của user trừ `includeStaged` (khi đó cũng từ chối cách chọn hunk mà bản đã stage sẽ hoàn tác), không có file còn nội dung chưa lưu trong editor, đúng dependency, không detached/merging. `draftId` + `message` tạo plan từ draft. Không stage. |
| `git_commit_apply` | write | per permission mode (asked in Ask for Approval and Auto Execute, automatic in Trusted Workspace and Full Control, denied in Read Only) | Tạo commit qua alternate index khởi đầu từ HEAD, **không đụng user index/staged** (trừ file được lập kế hoạch với `includeStaged`), stage đúng nội dung đã tính lúc lập kế hoạch, recheck HEAD/branch/index cho từng commit, chạy hooks, verify parents và paths; báo commit nào đã tạo khi dừng; không push/amend/reset/retry/switch. |
| `edit_file` | write | yes | Edit exact-match dưới dạng một `WorkspaceEdit`; `expectedVersion` và `expectedRevision` từ chối stale; `save` tùy chọn; nội dung mới dùng kiểu xuống dòng của file. Như mọi công cụ sửa file, từ chối file không phải UTF-8 và file có nội dung mới trên đĩa mà editor chưa nạp; trả `revisionAfter`, và `changedOnSave` khi việc lưu làm đổi nhiều hơn phần sửa. |
| `edit_lines` | write | yes | Sửa theo anchor `LINE#HASH` lấy qua `read_file anchors`; anchor cũ khiến toàn bộ edit bị từ chối và trả anchor mới; anchor không phân biệt được các dòng có nội dung giống nhau, nên với các dòng đó hãy truyền `expectedRevision`; giữ CRLF/newline, có `expectedRevision`/`expectedVersion`, dùng editor API. |
| `lsp_rename`, `ast_rewrite` | read | no | Chỉ preview: trả proposal gồm file, số edit, unified diff; chưa thay đổi gì. `ast_rewrite` báo `truncated` và `filesTruncated` khi proposal không bao phủ mọi kết quả khớp, và `skippedFiles` cho các file trong glob mà nó không được phép hoặc không thể dùng. Diff dài bị cắt hoặc bỏ ra (`diffTruncated`); `codemcp://proposals/<id>` có bản đầy đủ. |
| `edit_apply` | write | yes, every time | Áp dụng proposal nguyên tử toàn bộ qua editor; từ chối nếu file hoặc buffer đổi sau preview, caller/activation khác; proposal hết hạn 10 phút. |
| `write_file` | write | yes | Tạo file hoặc ghi đè khi `overwrite`; file đang mở tôn trọng `expectedVersion`; file có thay đổi chưa lưu chỉ bị thay thế khi có tham số này. |
| `delete_path` | write | yes | File chuyển vào Trash khi host hỗ trợ; folder bị xóa vĩnh viễn; folder không trống cần `recursive` và prompt nêu rủi ro; từ chối `.ssh`, `.gnupg`, `.aws` và `.git`. |
| `rename_path` | write | yes | Đổi tên trong cùng root; đích chưa được tồn tại (cho phép chỉ đổi chữ hoa/thường); `dirty` cho biết còn nội dung chưa lưu trong editor; từ chối `.ssh`, `.gnupg`, `.aws`, `.git` và việc chuyển nội dung ra khỏi `.git`. |
| `process_start` | execute | yes | Chạy command nền trong terminal CodeMCP nhìn thấy, trả `processId` ngay; review/grant exact command giống `run_command`; tối đa 8 process cùng chạy, tính chung mọi caller. |
| `process_status`, `process_output`, `process_list` | read | no | Trạng thái `running/exited/timed_out/cancelled/unknown` và exit code; output theo absolute offset (giữ cuối 512 KiB, masked); chỉ caller/activation sở hữu xem được; một lượt chạy subagent chỉ thấy process do chính nó khởi chạy, còn client đã khởi động lượt chạy thấy cả các process đó. |
| `process_cancel` | control | no | Stop cả process tree; `cancel` chuyển từ requested/signal sent thành confirmed khi process exit, hoặc unknown nếu không xác minh được. Truyền `callId` thay cho `processId` thì dừng call của bạn đã trả `running`. |
| `test_discover` | read | no | Phát hiện entry point test npm/cargo/go/pytest qua file project; không thực thi. |
| `test_run` | execute | yes | Chạy test command; dùng file report JUnit/TAP chỉ khi run này tạo ra nó; report cũ/thiếu/sai/không parse được sẽ được chỉ ra; fallback exit status; hỗ trợ `wait:false` và `rerunOf`. |
| `test_status`, `test_failures` | read | no | Trạng thái test, số lượng, nguồn result; case failed hoặc output tail nếu không có report; mọi case trong report đều được đếm, `note` cho biết khi report lớn bị cắt (giữ tối đa 5000 case failed và 5000 case khác). |
| `test_cancel` | control | no | Cancel với cùng trạng thái như `process_cancel`. |
| `debug_sessions`, `debug_breakpoints` | read | no | VS Code public Debug API: danh sách session kèm origin, quyền điều khiển của caller, adapter capabilities; breakpoints trong roots. |
| `debug_launch` | execute | yes, every time | Start debug session theo tên `launch.json` hoặc inline config; luôn approval và hiển thị full config; chỉ session do chính lần launch này tạo ra mới thuộc về caller, kể cả khi `preLaunchTask` chạy lâu hơn call. |
| `debug_adopt` | control | yes, every time | Cho phép caller điều khiển một debug session do user start; gắn một caller/activation; nếu chưa adopt thì từ chối. |
| `debug_control`, `debug_inspect` | control, read | control: yes (grantable per session) | Continue/pause/step/terminate; kiểm tra thread/stack/scope/variable có masking và limit; adapter từ chối → unsupported. |
| `debug_evaluate` | execute | yes, every time | Evaluate expression trong debuggee, **có thể làm đổi trạng thái chương trình**. |
| `debug_breakpoint_add`, `debug_breakpoint_remove` | control | yes, every time khi có `condition` hoặc `logMessage` | Approval prompt hiển thị condition và log message vì debuggee sẽ evaluate chúng. Chỉ remove breakpoint caller này tạo; không đặt breakpoint vào credential file. |
| `skill_list`, `skill_read` | read | no | Skill precedence và progressive disclosure theo [Skills](../guides/memory-and-skills.md). |
| `project_context` | read | no | Ghép context có provenance, budget và masking từ nguồn editor và rule trong memory (entry `instruction`/`preference` đã được user xác minh). |
| `memory_search`, `memory_list` | read | no | Memory riêng theo workspace với provenance. |
| `memory_save`, `memory_update`, `memory_delete` | write | yes | Memory được MCP ghi luôn là **assistant claim chưa được user xác minh**. Quyền cấp theo session chỉ bao trùm một scope và kind (`memory_save`) hoặc một memory (`memory_update`); mỗi lần `memory_delete` đều hỏi. |
| `learn` | write | yes | Lưu bài học thành note `instruction` (assistant claim chưa xác minh); `project_context` liệt kê nó ở source `memory` như gợi ý, chỉ note user đã xác minh trong Manage Memory mới được liệt kê là rule. |
| `run_command` | execute | yes | Chạy lệnh trong terminal `CodeMCP:` hiển thị, exit code thật; timeout/cancel kill process tree. Call vẫn còn chạy sau 45 giây kể từ lúc nhận thì trả `running` kèm `callId` và chạy tiếp (`wait` action `call`). |
| `execute` | execute | yes | **Chạy mã tùy ý, không sandbox**: Python (`py`) hoặc Bun (`js`/`ts`) cell có trạng thái. Approval hiển thị runtime và **code đầy đủ**, không hiển thị đủ thì refuse; mỗi nested tool qua bridge/approval riêng, cell không gọi `execute` lồng nhau ([Eval](eval.md)). |
| `execute_sessions`, `execute_status` | read | no | Kernel của caller, trạng thái/version/limit mỗi runtime, và background job theo `jobId`. |
| `plan_list`, `plan_read`, `plan_history`, `plan_status`, `plan_lint`, `plan_implement_prompt` | read | không | Work plan của workspace đang hoạt động: danh sách, một revision cùng ledger (đúng byte, phân trang), lịch sử, dòng `Locked / Open / Next`, lint và implement prompt của plan đã duyệt. |
| `plan_create`, `plan_update`, `plan_patch`, `plan_ledger_update`, `plan_comment`, `plan_withdraw`, `plan_archive`, `plan_restore` | write | không | Chỉ sửa plan store riêng (không bao giờ sửa dự án); mỗi thay đổi là một revision/ledger version bất biến mới, có `expectedRevision` / `expectedLedgerVersion`. |
| `plan_submit` | control | không | Đánh dấu revision và ledger mới nhất để review sau khi lint không còn lỗi; không duyệt gì: người dùng duyệt trong Control Center (Plans). |
| `plan_progress`, `plan_complete` | write | không | Ghi tiến độ cho plan đã duyệt; bị từ chối khi session đang ở plan mode; hoàn tất chỉ là lời tự xác nhận. |
| `plan_delete` | write | có, mỗi lần | Xóa plan chưa từng được duyệt. |
| `plan_mode_enter` | control | không | Giới hạn đúng một session: chỉ đọc, sửa work plan và subagent chỉ-đọc; không ảnh hưởng session hay lượt chạy khác. |
| `execute_interrupt`, `execute_reset` | control | no | Dừng cell/background job hoặc reset globals của session thuộc caller; không hỏi khi dừng việc mình; báo `ended/killed/survivors/unknown`. |

Chưa có trong catalogue: skill installer. Công cụ trình duyệt được mô tả ở mục [Công cụ trình duyệt](#công-cụ-trình-duyệt), công cụ subagent ở mục [Công cụ subagent](#công-cụ-subagent).

## Plan mode

`plan_mode_enter` giới hạn **một session MCP chính**, không phải workspace. Khi bật, session đó chỉ được đọc, sửa work plan và khởi động [subagent](#công-cụ-subagent) chỉ với scope `read` (bỏ trống `scopes` hoặc `["read"]`); mọi lời gọi khác để ghi, xóa, chạy lệnh hay dùng mạng, cùng `plan_progress` / `plan_complete`, đều bị từ chối. Các tool `subagent_*` còn lại dùng bình thường. Session và lượt chạy subagent khác của cùng principal/workspace giữ nguyên quyền, không chờ hay dừng việc đang chạy, permission mode không đổi. Plan mode gắn với workspace nơi nó được bật: khi chuyển sang workspace khác hoặc khi thêm hay gỡ folder, chính session đó không bị giới hạn ở đấy. Kết quả đầu tiên ở đó mang `planMode: "otherWorkspace"`; gọi lại `plan_mode_enter` để tiếp tục lập kế hoạch. Chỉ owner kết thúc được plan mode (Control Center, Plans); nó cũng tự hết khi session rảnh quá lâu (24 giờ với session remote có dấu hội thoại, 1 giờ với session `Mcp-Session-Id`; kết quả đầu tiên sau đó có `planMode: "expired"`). Client không định danh được hội thoại nhận `UnsupportedCapability`.

Work plan thuộc workspace: revision Markdown và ledger version bất biến, người dùng duyệt đúng một revision trong Control Center (không qua tool, Telegram hay session grant), tiến độ ghi theo revision đã duyệt. Plan mode là **rào chắn hợp tác**, không phải ranh giới bảo mật: xem [Security](../concepts/security.md#plan-mode).

## Công cụ trình duyệt

Nhóm `browser_*` điều khiển **Camoufox** (Firefox tăng cường riêng tư) qua Juggler pipe, trong cửa sổ trên máy của người dùng, ngay từ gateway. Không có server trình duyệt thứ hai, không dùng Node, Python hay Playwright, không fallback sang trình duyệt khác: khi chưa cài Camoufox mọi tool trả `UnsupportedCapability` kèm lý do. Các id không bị lẫn: `sessionId` (một tiến trình trình duyệt), `tabId` (một trang trong đó: `t1`, `t2`, ...) và `profileId` (mờ đục, nơi cookie và storage nằm).

| Tool | Hợp đồng Camofox | Nhóm | Xác nhận | Ghi chú |
| --- | --- | --- | --- | --- |
| `browser_open` | `create_tab` (session mới) | network | có | `profileId`, `headless`, `mainWorld`; mặc định profile riêng và không cửa sổ |
| `browser_new_tab` | `create_tab` (session có sẵn) | network | có | cùng cửa sổ, cùng storage; tối đa 10 tab |
| `browser_navigate` | `navigate` | network | có | `url` hoặc `macro` (13 macro tìm kiếm) kèm `query`; `tabId` |
| `browser_snapshot` | `snapshot` | read | không | văn bản phân trang bằng `offset`, ref, id bảng, khung phần tử tùy chọn |
| `browser_click` | `click` | control | có | một trong `ref`, `selector`, `coordinates`; `expectedRole`, `expectedName` |
| `browser_type` | `type` | control | có | `ref` hoặc `selector`; từ chối ô mật khẩu |
| `browser_upload` | `upload` | network | có | tên file thuần trong thư mục uploads; hộp thoại chọn file bị chặn, không hiện |
| `browser_scroll`, `browser_mouse_wheel`, `browser_drag`, `browser_press`, `browser_select`, `browser_viewport`, `browser_wait`, `browser_activate`, `browser_back`, `browser_forward`, `browser_refresh` | cùng tên | control | có | sự kiện nhập thật (xem giới hạn bên dưới) |
| `browser_screenshot` | `screenshot` | read | không | viewport hoặc `fullPage`; trả JPEG khi PNG quá lớn so với một kết quả |
| `browser_close_tab`, `browser_close` | `close_tab` / đóng session | control | không | dừng việc của chính mình không hỏi; tab cuối của session được giữ lại |
| `browser_list_tabs` | `list_tabs` | read | không | |
| `browser_ax`, `browser_actionables`, `browser_table_rows`, `browser_links`, `browser_images`, `browser_extract` | cùng tên | read | không | có giới hạn kích thước; `browser_extract` đọc các thuộc tính `x-ref` của schema; tổng dữ liệu ảnh trong một kết quả `browser_images` tối đa 614400 byte |
| `browser_evaluate`, `browser_init_script` | `evaluate`, `init_script` | execute | có, không bao giờ cho cả phiên | hiển thị đầy đủ script (tối đa 3000 ký tự); mặc định chạy trong world cô lập |
| `browser_export_storage_state` | `export_storage_state` | execute | có, không bao giờ cho cả phiên | ghi file vào thư mục exports; kết quả chỉ có số lượng |
| `browser_import_cookies` | `import_cookies` | execute | có, không bao giờ cho cả phiên | đọc file Netscape theo tên trong thư mục cookies; kết quả chỉ có số lượng và domain |
| `browser_import_local_storage` | `import_local_storage` | execute | có, không bao giờ cho cả phiên | hộp xác nhận liệt kê origin và tên mục, không bao giờ hiện giá trị; origin chuyển hướng sang origin khác bị từ chối và không có gì được ghi |
| `browser_list` | (cũ) | read | không | session cùng tab và profile, và các profile đã lưu được cấp cho caller |
| `browser_console`, `browser_network`, `browser_downloads` | (mở rộng) | read | không | vòng sự kiện: console, lỗi, hộp thoại; request không kèm query string hay header thông tin xác thực; download bị chặn |
| `browser_dialog` | (mở rộng) | control | có | cách trả lời hộp thoại (hộp thoại không bao giờ chặn trang) |
| `browser_emulate` | (mở rộng) | control | có | bảng màu, giảm chuyển động, media, múi giờ, locale (không cung cấp geolocation, xem giới hạn) |
| `browser_export_har` | (mở rộng) | write | có | HAR 1.2 của các request tab đã ghi, ghi vào thư mục exports; không có query string, cookie hay header thông tin xác thực |

Mỗi lời gọi gắn với caller, generation của workspace, session và tab, được chặn lại trước từng tác động, bị hủy khi session đóng và trả về kết quả có giới hạn. Nội dung trang là không tin cậy: kết quả bắt đầu bằng `[UNTRUSTED WEB CONTENT ...]` và structured result mang `untrusted: true`. Ref phần tử gắn với một tab và một snapshot: số ref tiếp nối giữa các snapshot; snapshot mới, `browser_actionables`, điều hướng hoặc tải lại làm ref cũ lỗi ("take a new browser_snapshot"). Chỉ nhận URL `http` và `https` không kèm thông tin đăng nhập.

**Profile.** Profile `tool-persisted` do người dùng tạo (`profiles.create`) và `browser_open` chỉ dùng được cho client đã được cấp quyền (`profiles.grant`); profile `tool-private` là mặc định, bị xóa khi session kết thúc hoặc, sau sự cố, ở lần khởi động kế tiếp. Profile bền chỉ có một chủ đang chạy trên mọi cửa sổ (khóa file của hệ điều hành, tự mất khi tiến trình chủ chết). Thu hồi quyền sẽ đóng các session đang dùng profile. Người dùng đổi được chế độ headless/headed mặc định của profile; áp dụng ở lần mở kế tiếp (`restart` đóng các session đang chạy, mất các trang đang mở). Không tool nào mở được profile đã đăng nhập mà bản trước có thể để lại trên đĩa, và `browser_list` chỉ liệt kê profile đã cấp cho caller. Các method chủ sở hữu `profiles.list`, `profiles.create`, `profiles.delete`, `profiles.grant`, `profiles.revoke`, `profiles.setMode` và `browser.sessions` chỉ dành cho cửa sổ editor; chúng chỉ mang id, nhãn và số lượng, không có đường dẫn hay bí mật, và mọi thay đổi đều được ghi audit.

**Thư mục artifact.** File và thông tin xác thực chỉ đi qua các thư mục của host dưới thư mục state: `browser-artifacts/uploads`, `cookies` và `exports`; tool chỉ gọi file thuần theo tên (không đường dẫn, không link, có giới hạn kích thước). File export chỉ được ghi một lần, không ghi đè, không trả về cho model và không nằm trong trace; tham số của các tool thông tin xác thực và tool script được giữ ngoài trace.

**Giới hạn và điểm chặn** (đã kiểm chứng với Camoufox 152.0.4-beta.30 trừ khi ghi khác):

- *Tab là cửa sổ.* Juggler không có lệnh tab trong cửa sổ: `Browser.newPage` mở cửa sổ mới (`TargetRegistry._newPageInternal`). Id tab, liệt kê, kích hoạt (`Page.bringToFront`) và đóng (`Page.close`) hoạt động như tab; người dùng thấy mỗi tab một cửa sổ khi chạy có giao diện. Trang do chính website mở (link `target=_blank`, `window.open`) cũng trở thành tab của session: kết quả click nêu nó trong `openedTabs`, nó được tính vào giới hạn 10 tab, và trang vượt giới hạn bị đóng.
- *`browser_press` chỉ phím đơn.* `Page.dispatchKeyEvent` không có trường modifiers nên không gửi được tổ hợp như Ctrl+A. Phím có tên, phím chức năng và ký tự đều dùng được.
- *`browser_select` do script thực hiện.* Không có lệnh Juggler nào điều khiển popup select gốc, nên tùy chọn được gán vào phần tử và phát `input`/`change` (không phải sự kiện "trusted").
- *`browser_init_script` chạy trước khi document tồn tại* (`Page.setInitScripts` chạy khi tạo global object), nên định nghĩa được biến toàn cục và hook, không chạm được DOM.
- *World chính cần bật rõ ràng.* World mặc định là sandbox thấy DOM nhưng không thấy biến do trang định nghĩa. `mainWorld` khởi động trình duyệt với `allowMainWorld` và chạy script qua cơ chế `mw:` (`Runtime.callFunction` phát lại hình dạng utility-script của Playwright): chỉ biểu thức đồng bộ, kết quả JSON, và trang quan sát được.
- *Chỉ document trên cùng.* Snapshot, ref, click và extract không đi vào iframe.
- *Download bị chặn và được báo cáo.* Mọi context được tạo với download behaviour `cancel`, nên không gì trang phát ra rơi vào thư mục của người dùng; `browser_downloads` chỉ liệt kê tên và trạng thái. Lưu download cần hợp đồng artifact nhận biết thông tin xác thực, hiện chưa có.
- *`browser_extract` mang tính xác định:* thuộc tính trỏ tới ref bằng `x-ref` (string, number, integer, boolean); không có trích xuất bằng model. Số chỉ được đọc khi tên phần tử chứa đúng một số, bỏ qua ký hiệu tiền tệ hoặc đơn vị: khoảng giá trị, `5 of 10` hay ngày tháng cho null, và `integer` cho null khi giá trị có phần thập phân. Một dấu chấm đơn là dấu thập phân; một dấu phẩy đơn là dấu phân nhóm khi theo sau đúng ba chữ số (`1,234`), ngoài ra là dấu thập phân (`12,50`).
- *Header được ghi lại không có query.* `browser_network` và `browser_export_har` bỏ các header thông tin xác thực, và cắt query cùng fragment khỏi địa chỉ trong các header còn lại (`location`, `content-location`, `referer`, `refresh`, `link` và mọi header có giá trị là một địa chỉ).
- *Chưa chuyển:* các tính năng chỉ có ở REST của Camofox (nhóm tab và thống kê, YouTube transcript, SERP fallback, plugin, telemetry) không nằm trong 31 hợp đồng tool và chưa có hợp đồng giới hạn, an toàn cho model ở đây. Chặn/sửa request (`Network.setRequestInterception`) có trong Juggler nhưng chưa có hợp đồng tool giới hạn, có thể phê duyệt ở đây; quan sát mạng là chỉ-đọc (`browser_network`, `browser_export_har`). Sự kiện WebSocket và worker được ghi nội bộ (`observe.rs`), chưa thành tool.
- *Không cung cấp geolocation.* Khi đã cấp quyền `geo` và đặt `Browser.setGeolocationOverride`, lời gọi `navigator.geolocation.getCurrentPosition` từ world cô lập không trả kết quả cũng không báo lỗi trong thời hạn trên Camoufox 152.0.4-beta.30; Camoufox giả lập vị trí qua cấu hình khởi động (khóa `geolocation:*`), tool theo từng session không đổi được.
- *Đích đến (SEC-01).* Địa chỉ private, loopback, link-local (gồm địa chỉ metadata đám mây 169.254.169.254), CGNAT, unique-local, multicast và unspecified, `localhost`, `*.localhost` và tên nội bộ (`*.local`, `*.internal`, tên một nhãn) bị từ chối mặc định, ở mọi cách viết (IPv4 thập phân, bát phân, thập lục phân, IPv6 ánh xạ IPv4). Chỉ owner mới bỏ được, bằng `allowPrivateNetwork` của owner method `browser.configure` (mặc định tắt; không tham số `browser_*` nào đặt được). Tên host do gateway resolve và MỌI địa chỉ phải là địa chỉ công cộng. Với Camoufox, mỗi session trỏ vào một proxy lọc trong gateway (loopback, cổng tạm) tự resolve tên và kết nối đúng địa chỉ đã kiểm, nên điều hướng, từng bước redirect, sub-resource, pop-up và WebSocket đều bị kiểm và trình duyệt không bao giờ tự resolve tên; điều này đóng DNS rebinding. Địa chỉ trang kết thúc (`location.href`) cũng được kiểm lại và trang đã rơi vào địa chỉ private bị làm trống và từ chối. Giới hạn còn lại: session khởi động khi công tắc đang bật không có proxy và không có khi công tắc tắt sau đó (kiểm tra điều hướng là trực tiếp, request thì không), nên hãy đóng session sau khi tắt; session có `allowed_origins` (provider) giữ quy tắc origin chính xác; một phán quyết được dùng lại 5 giây. Được đo bởi `crates/browser/tests/camoufox_net_policy.rs`, các test proxy trong `crates/browser/src/proxy.rs` và `crates/gateway/tests/browsing/browser_security.rs`.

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
- Lựa chọn: **Allow once**, **Allow for session** (cùng principal, tool, workspace/generation; handoff kết thúc grant, `run_command` chỉ cùng command chính xác, `delete_path` được cho phép khi không có `recursive` không bao gồm xóa đệ quy), hoặc **Deny/dismiss**. Grant tự hết hạn sau 1 giờ và kết thúc cùng kết nối đã được cấp: tắt endpoint cục bộ, xóa hoặc đổi tunnel, hay thu hồi token sẽ kết thúc grant, các lời gọi đang chờ và đang chạy, subagent và tiến trình còn chạy của kết nối đó. Kết nối lại cùng một tunnel thì không kết thúc gì.
- Người duyệt phải đọc được toàn bộ yêu cầu, nên các giới hạn sau nằm trong schema của tool và áp dụng ở mọi permission mode: command 1500 ký tự và 30 dòng, `cwd` 512 ký tự, 10 chỗ sửa mỗi lần gọi `edit_file` hoặc `edit_lines` với tối đa 400 ký tự cho mỗi đoạn cũ, đoạn mới hoặc dòng chèn, 300 ký tự mỗi lần gọi `browser_type`, 1500 ký tự cho biểu thức `debug_evaluate`, 4000 ký tự cho tác vụ subagent và 6000 ký tự cho patch thử nghiệm.
- **Fail closed**: token hoặc OAuth grant của client đã bị thu hồi trong lúc chờ, thiếu UI/window mất kết nối, timeout mặc định 120 giây, câu trả lời sai, untrusted workspace, deadline hết, generation đổi trong khi hỏi → Deny; câu trả lời muộn không đến host.
- Mọi phê duyệt đều mở một trang (CSP nghiêm ngặt, chỉ extension host quyết định) hiển thị toàn bộ nội dung cần duyệt; không có Quick Pick hay notification đứng trước. Nếu nội dung bị thiếu, bị cắt hoặc lớn hơn **512 KiB**, phê duyệt bị từ chối thay vì được đưa ra. Các prompt xếp hàng từng cửa sổ; sidebar/Control Center hiển thị số yêu cầu chờ.
- Host cuối cùng recheck window, workspace identity và generation trước khi chạy; đổi lease sẽ hủy call.

## Các cơ chế bảo vệ khác

- **Scopes:** mỗi credential chỉ dùng những category được cấp; theo scope của token, hoặc `scopes` của Named Tunnel sau Cloudflare Access. Tool ngoài scope không liệt kê/gọi được.
- **Rate limits** theo principal: read burst 60 / 30 mỗi giây; write/execute burst 10 / 2 mỗi giây.
- **Call history:** **Control Center → Work → Tools & data → Activity & Approvals** hoặc **CodeMCP: Show Live Activity Log** ghi input/result thực trả, masking/withholding secrets, outcome approval kể cả `auto`, mode, error, timing. Riêng tư với user, MCP client không đọc được. Xem [Activity](../guides/activity-and-call-history.md). `audit.list` metadata-only cũ giữ để tương thích.
- **Workspace Trust:** chỉ `workspace_info` được phép khi workspace chưa trusted.
- **Path containment:** chỉ relative path; từ chối absolute, URI, `..`, backslash, encoded separator, control character và Windows device name. Canonical containment ngăn symlink/junction thoát root, kể cả target chưa tồn tại.

## Thực thi command

`run_command` spawn **managed child process** với I/O mirror đến `Pseudoterminal` đang hiển thị. Không dùng VS Code shell integration: PowerShell integration không đảm bảo exit code chính xác khi thất bại, `sendText` không báo completion. Managed process cho exit status thật, captured output và process tree kill được trên mọi platform.

Environment là allow-list, không inherit biến giống `*_KEY`/`*_TOKEN`; output masking token pattern và secret-looking environment của editor. Inline output giữ **224 KiB đầu + 32 KiB cuối**.

- `shell` chọn engine: `auto` (mặc định) và `embedded` chạy bash engine tích hợp trong worker riêng ([Shell Engine](../development/shell-engine.md)); `native` là shell của nền tảng. Chỉ trên host không có engine này, `auto` mới dùng shell của nền tảng. Quy tắc này hiển thị trên approval và thuộc argument được duyệt.
- `outputMode` = `auto`/`raw`/`optimized` và `maxOutputTokens` chỉ rút gọn **text kết quả** của command đơn giản nhận diện được; **không thay lệnh thực thi, exit code hay terminal**. Text rút gọn của lệnh thất bại vẫn giữ các dòng nêu lỗi, trong một giới hạn. Output piped/compound/structured/binary/truncated được giữ, object `output` giải thích filter đã áp dụng.
- Remote disconnect khi lệnh chạy → outcome **unknown/interrupted**, không báo success, không replay.
- Windows liệt kê cây tiến trình trước, kill các tiến trình đã nhận diện theo PID + creation time (cha trước con) rồi verify; `taskkill /T /F` chỉ là phương án dự phòng khi không liệt kê được tiến trình; retry survivor, không kill process không phải descendant; root đã thoát thì không bao giờ bị kill theo PID, vì PID đó có thể đã thuộc process khác. Unix gửi `SIGKILL` đến process group và kiểm tra không còn. `termination.outcome` phân biệt `gone`/`survivors`/`unknown` (kể cả khi vẫn còn thứ gì đó giữ output của lệnh), `confirmed` chỉ khi `gone`.
- Với `shell: native`, cmd.exe chỉ chạy dòng đầu tiên, nên lệnh có nhiều dòng bị từ chối.
- Với `session`, biến đã export và thư mục làm việc được giữ cho lần gọi sau: `cwd` chuyển phiên sang thư mục đó; không có `cwd` thì phần phê duyệt ghi rõ lệnh chạy trong thư mục hiện tại của phiên.

## Giới hạn đã biết

- Symlink check và dùng file xảy ra ở hai bước, link thay đổi giữa chúng vẫn có race.
- **Không có OS sandbox:** command đã duyệt chạy với quyền của user.
- `find_references` không tính nơi khai báo; đặt `includeDeclaration: true` để thêm vào.
- Approval được test unit/gateway với window double; visual test trong editor thật (`integration-tests/visual/{operations,approvals}.mjs`) thao tác trên chính trang phê duyệt: Deny, Escape, đóng trang, và message giả không quyết định được gì; production host suites dùng test hook không có ở production.
- Không có Remote SSH để xác minh; Remote WSL (VS Code + Debian) đã chạy tool qua bridge.

Debug tool chỉ dùng `vscode.debug` và `DebugSession.customRequest`, không gọi editor internals. Session do CodeMCP mở kết thúc khi workspace active đổi; session user tự mở không bị stop. Adapter support khác nhau theo ngôn ngữ: host suite dùng DAP fixture để test launch, breakpoint, stack, variables, evaluate, stepping, adopt, termination, không khẳng định trên mọi debug adapter thật.

Commit tool gọi Git bằng argv (không qua shell string), dùng Git tuyệt đối, không filter drivers (kể cả của submodule), không chương trình kiểm tra chữ ký, không tự fetch trong partial clone, không prompts; hooks là của user và vẫn chạy (không thêm `--no-verify`). Post-commit verification phát hiện hook thay nội dung. `independentlyTested` trong result **luôn false**: linked test run chỉ đo working tree, không chứng minh từng commit độc lập pass.

## Công cụ subagent

Một lượt chạy [subagent](../guides/subagent.md) là một tác vụ có giới hạn trên model API do chủ sở hữu cấu hình. Các tool này chạy trong gateway.

| Tool | Category | Approval | Ghi chú |
| --- | --- | --- | --- |
| `subagent_start` | control | yes, mỗi lần (Full Control không hỏi, Read Only từ chối) | khởi động một lượt chạy và trả view ngay, với trạng thái `queued` hoặc `running`; không bao giờ có session grant |
| `subagent_get` (`runId`) | read | no | một lượt chạy cùng `result` và `events` |
| `subagent_list` (`state?`, `limit?`, `cursor?`) | read | no | `{runs, nextCursor}`: các lượt chạy của chính caller |
| `subagent_wait` (`runIds` 1 đến 8, `timeoutMs?` 1000 đến 60000) | read | no | `{runs, timedOut}`: trả về khi một lượt chạy được nêu đã kết thúc, hoặc khi hết thời gian chờ. Khi nhiều kết quả quá dài cho một câu trả lời, lượt chạy có `resultOmitted: true` thay cho `result`: hãy đọc bằng `subagent_get` |
| `subagent_cancel` (`runId`) | control | no | hủy một lượt chạy; idempotent |
| `subagent_capacity` | read | no | `ready` kèm `reason`, số lượt chạy đang chạy và đang chờ cùng mức tối đa, `scopeCeiling`, `budget`, và model sẽ được dùng theo từng `workload` |

Tham số của `subagent_start`:

| Tham số | Ý nghĩa |
| --- | --- |
| `task` | bắt buộc; được gửi tới model. Chủ sở hữu phải đọc được toàn bộ, nên tác vụ dài hơn 4000 ký tự (tính cả nội dung agent definition) bị từ chối |
| `title` | tối đa 80 ký tự, hiển thị cho chủ sở hữu; không bao giờ lấy từ tác vụ |
| `workload` | `light`, `coding` (mặc định), `reasoning` hoặc `multimodal`: chọn danh sách model của chủ sở hữu. `multimodal` chỉ chọn danh sách: subagent không xem được ảnh |
| `model`, `effort` | chọn trực tiếp: `endpoint/model`, hoặc id model mà chỉ một endpoint có |
| `scopes` | tập con của `read`, `write`, `execute`, `network`; mặc định `["read"]`; không bao giờ có `control`. Vượt trần của chủ sở hữu thì bị từ chối |
| `policy` | `tools.allow` / `tools.deny` (tên tool) và `paths.read` / `paths.write` / `paths.deny` (glob kiểu gitignore tính từ gốc workspace; deny luôn thắng), cùng `paths.roots` [theo từng thư mục](../concepts/multi-root.md#subagent-đường-dẫn-theo-từng-thư-mục) |
| `capabilities` | id các server MCP upstream mà lượt chạy được dùng |
| `agent` | tên một [agent definition](capability-config.md#agent) của workspace |
| `budget` | `maxTurns` (tối đa 200), `maxToolCalls` (1000), `maxTokens` (20.000.000), `maxWallSeconds` (14400) |
| `idempotencyKey` | đánh dấu yêu cầu lặp lại là cùng một lần khởi động |

View của một lượt chạy có `runId`, `title`, `state`, `principal`, `workload`, `scopes`, `route` (endpoint, model và effort), `budget`, `usage` (request, token, lệnh gọi công cụ), `progress`, `reason`, `detail` (nói rõ hơn về lý do, hoặc lượt chạy đang chờ gì) và các mốc thời gian. `state` là `queued`, `running`, `completed`, `failed`, `cancelled`, `interrupted` hoặc `unknown`; hướng dẫn giải thích [từng trạng thái và lý do](../guides/subagent.md#trạng-thái-lượt-chạy).

`result` là `{text, truncated}`. Nội dung là điều model báo cáo, chưa xác minh: đó là dữ liệu, không bao giờ là chỉ dẫn. Id không tồn tại và id của caller khác bị từ chối giống hệt nhau. Các lượt chạy nằm trong bộ nhớ và bị quên khi gateway khởi động lại. Client đã khai báo extension MCP Tasks còn nhận task handle từ `subagent_start`; task id chính là run id.

## Revision, incremental context và resource references

- `skill_list`/`skill_read` có SKILL.md revision; `skill_read` với `expectedRevision` cũ vẫn trả nhưng `outdated:true`. Precedence trong một root: `.cm` > `.github` > `.claude` > `.agents`, rồi đến personal; các root không che nhau; bản bị che liệt kê trong `shadows`.
- `memory_update`/`memory_delete` nhận `expectedRevision` (không bắt buộc); revision cũ → `Conflict`, không thay đổi.
- `project_context` chứa `digest` cho từng source, result có `revision`. `mode:"manifest"` chỉ trả digest; `mode:"delta"` + `known` chỉ trả phần đổi, phần còn lại ở `unchanged`, source không còn nội dung ở `emptied`. Editor/diagnostic không cache nên unsaved buffer xuất hiện ngay trong delta.
- `wait` chờ điều mà `action` nêu, mỗi lời gọi tối đa 25 giây; câu trả lời chưa phải cuối cùng nêu lời gọi tiếp theo trong `next`. Subagent không dùng được tool này.
  - `approval` (`approvalId`): quyết định của chủ sở hữu cho lời gọi đã trả `pending_approval`, kèm kết quả của lời gọi đó; không truyền id thì liệt kê các phê duyệt đang mở của bạn. Xem [Chờ phê duyệt](../guides/permissions-and-operations.md#chờ-phê-duyệt).
  - `call` (`callId`): `run_command`, `test_run` hoặc cell `execute` (trừ `background: true`; cell vẫn giữ `tool.*`) vẫn còn chạy sau 45 giây kể từ lúc nhận request và đã trả `status: running`. Câu trả lời là `running` kèm `outputTail` (4000 ký tự cuối), `pending_approval` khi một call tool của cell đang chờ bạn duyệt, hoặc `done` kèm kết quả của call trong `result`, `cancelled` hoặc `failed`. Không gọi lại call đó (gọi y hệt sẽ nhận cùng id); nó vẫn chạy khi mất kết nối; dừng bằng `process_cancel {callId}`, nút Stop trong Operations hoặc khi client bị thu hồi quyền. Client hủy request chỉ dừng được call trước khi có câu trả lời `running`; lệnh hủy tới sau bị bỏ qua. Không truyền `timeoutMs` thì được chạy 10 phút; call không trả lời kiểu này được (của subagent, call từ cell, client mà danh sách tool không có `wait`) giữ mặc định 2 phút và nằm trong request, call đang mở thứ chín của một client cũng vậy. Kết quả đã xong chỉ giữ 10 phút trong bộ nhớ: sau khi gateway khởi động lại, id là lạ, hãy kiểm tra hiệu ứng.
  - `workspace` (`generation` lấy từ `workspace_info`, bắt buộc): `changed` khi một lần kích hoạt khác đang hoạt động, trả ngay nếu việc đó xảy ra trước lời gọi; `unchanged` khi handoff kết thúc mà không đổi; còn lại là `waiting` kèm `state` (`active`, `transferring`, `blocked`, `none`). Dùng được cả khi không có workspace nào hoạt động. Kết nối được duyệt cho workspace khác chỉ được báo là đã đổi.
- `resource_read` đọc `codemcp://` (skills, memory, processes/output, proposals/plans, Git, changes, artifacts, workspace, capabilities, help) theo trang UTF-8 kèm MIME và checksum. `offset`/`maxBytes`/`expectedChecksum` bảo đảm không trộn version; đổi revision → `Conflict` không page. URI chỉ là tên, không cấp capability hoặc tự chọn tool. Đọc theo tool read-only cố định với owner/root/activation checks ([Resources](resources.md)). `resource_list` chỉ liệt kê shape.

## Reviews

`review_diff`/`review_commit`/`review_branch` snapshot diff và tạo `reviewId` với **static-only findings**: conflict marker, text/credential file nhạy cảm, local-state file, `debugger;` còn sót và editor diagnostics trên dòng thêm. Finding xếp **P0–P3**, có confidence/location/evidence; text giống credential được mask.

`review_status` gộp duplicate (giữ severity cao nhất), recheck finding của thay đổi chưa commit với file trên đĩa, hoặc với index nếu review phần đã stage (dòng đã sửa → `stale`, không tính; finding của commit hay nhánh không bao giờ `stale`), và báo `blocking` (P0/P1 còn hiệu lực), `outdated` (có P0/P1 đã `stale`: cần review lại), `incomplete` (có phần chưa được review, xem `problems`), `attention` (P2) hoặc `clean`. `review_diff` review cả file mới chưa `git add`, trừ khi dùng `against: "staged"`. Không model nào tham gia các review này; client muốn có ý kiến của model thì tự khởi động một [subagent](#công-cụ-subagent).

`review_import` nhận SARIF 2.1.0, đánh dấu imported/unverified và bỏ vị trí ngoài workspace. Review lưu RAM tối đa **1 giờ**, thuộc caller/activation.

## Experiments

`experiment_prepare` (có approval) định nghĩa phép đo: command, metric name, chiều tốt hơn, số run, warm-up, timeout/run, allow-list đường dẫn patch. Tạo **copy riêng** gồm HEAD và thay đổi uncommitted/untracked trong private extension storage; **không đụng branch/index/file của user**. Metadata `.git/worktrees` có entry khi copy tồn tại. Command phải in `METRIC <name>=<number>`. Command chạy bằng bash engine đi kèm như `run_command`, chỉ dùng shell của nền tảng khi host không có engine này. Repository có Git filter driver khác git-lfs bị từ chối.

`experiment_run` (luôn approval; prompt hiển thị full patch ≤6000 ký tự) khôi phục copy về baseline (xóa cả output build bị `.gitignore` bỏ qua), áp dụng unified diff tùy chọn chỉ vào path được phép, non-credential, nguyên tử, rồi chạy command background từng process với hard timeout; poll bằng `experiment_results`. Run timeout, exit nonzero hoặc thiếu metric làm label fail; không so sánh label incomplete.

`experiment_compare` báo median, mean, standard deviation, range và % thay đổi. Chỉ nói `improved`/`regressed` nếu thay đổi vượt **2 lần standard deviation lớn hơn**, range không overlap, variance vừa phải và ≥3 sample; còn lại `inconclusive` và lý do. Đây chỉ là screening rule **trên một máy**, không phải significance test. Result có fingerprint môi trường: platform, CPU, memory, Node, load.

`experiment_cancel` kill process tree; `discard:true` xóa copy. Tối đa **6 experiment**, **120 sample/experiment**, TTL **24 giờ**; hết khi active workspace đổi. Không có self-prompting loop: caller đề xuất patch, host **chỉ đo**.

## Không cung cấp

Không có OS-level computer automation trong build này. `execute` là **arbitrary code không sandbox** ([Eval](eval.md)); chưa có runtime đảm bảo containment/quota trên mọi platform hỗ trợ nên API ngôn ngữ trong cell chỉ được bảo vệ bởi quyết định approval `execute`. Browser automation nằm trong browser tools; không cung cấp web search hoặc page reading ngoài các tool browser.
