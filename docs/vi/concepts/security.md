# Bảo mật CodeMCP

**Ngôn ngữ:** [English](../../concepts/security.md) · **Tiếng Việt**.

CodeMCP mở quyền truy cập **một workspace VS Code** cho MCP client, có thể từ Internet qua tunnel. Đây là một bề mặt thực thi dành cho người dùng thật. Tài liệu mô tả **threat model**, những gì được bảo vệ, phạm vi kiểm thử và rủi ro còn lại.

## Đây không phải là gì?

**Workspace Trust, path containment và approvals là chính sách, không phải OS sandbox.** Khi người dùng duyệt shell command, chương trình chạy bằng toàn bộ quyền của user và có thể đọc, ghi hoặc gửi bất kỳ dữ liệu nào user truy cập được. Không thể đảm bảo kill process trên remote host khi mất kết nối. Tương tự `execute` thực thi code bằng quyền user, không sandbox ([Eval](../reference/eval.md)).

## Ranh giới tin cậy và route

```mermaid
flowchart LR
  C[MCP client / tunnel] -->|Bearer, Access JWT, OpenAI Tunnel| I[Gateway ingress]
  I --> P[Principal và scopes]
  P --> B[Workspace + generation binding]
  B --> A[Approval + rate limit + audit]
  A -->|IPC: pipe/socket, token, window id| U[CodeMCP UI]
  U -->|typed envelope in-process| W[CodeMCP workspace]
  W --> T[Tool / process / native engine]
```

**Mọi hop đều kiểm tra lại:** ingress xác thực caller và principal; tại admission gateway bind lease (window/workspace/generation), coordinator tái kiểm tra trước dispatch; UI kiểm tra lease; workspace host fence thêm lần nữa, abort work đang chạy nếu lease đổi. Request stale bị từ chối, **không reroute**.

## Permission mode và dừng tác vụ

| Nguy cơ | Cơ chế bảo vệ | Kiểm thử |
| --- | --- | --- |
| Nâng quyền bằng mode | Mode chỉ chọn ask/auto/deny **sau** authentication/scopes/Trust/owner/validate/review/rate limit. Full Control không mở rộng scope tunnel/key, không bỏ review, credential-file protection hoặc audit | `crates/gateway/src/policy.rs`, `crates/gateway/tests/policy/governance.rs` |
| Quyền stale/suy diễn | Mặc định Ask for Approval, lưu theo workspace, không suy ra từ grant. Đổi mode được ghi atomically trước rồi kết thúc session grants; prompt cũ không tự được duyệt và mode mới deny vẫn thắng | `governance.rs` race/restart tests |
| Stop công việc người khác | Chỉ holder window qua IPC local; remote client không có quyền dừng; debug session của user không bị dừng; ID activation khác như unknown | `tests/runtime/operations.rs`, `operations.test.ts` |
| Báo stop thành công giả | Requested chưa phải confirmed, outcome unknown vẫn block đến khi user reconcile | Operations/coordinator journal tests |
| Prompt không đủ chi tiết | Thiếu, cắt hoặc quá lớn → deny; detail webview chỉ nhận quyết định qua extension host, không chấp nhận message giả | `approval-detail.test.ts` |

## Trang approval và OAuth consent

Câu hỏi cấp quyền hoặc cho phép effect được hiển thị bằng **trang có theme và CSP nghiêm ngặt** mở trực tiếp trong UI window: tool approval và OAuth consent. **Không có toast hoặc Quick Pick chặn ở trước**, chúng cũng không thể tự quyết định. Notification chỉ báo outcome; Control Center có thể khởi động flow nhưng **không tự approve**. Nếu subject không hiển thị đầy đủ hoặc trang không thể mở thì **Deny**. Xem [Editor UI](../guides/editor-ui.md), [OAuth](../connections/oauth.md), [Native UX](../development/native-ux.md).

## Plan mode

Plan mode (`plan_mode_enter`) giới hạn đúng một session MCP chính: chỉ đọc, sửa work plan và subagent chỉ-đọc. Đây là **rào chắn hợp tác, không phải ranh giới chống client thù địch**: dấu hội thoại (`openai/session`) là metadata do client gửi, và client kết nối lại bằng `Mcp-Session-Id` mới sẽ có session mới không bị giới hạn. Ranh giới vẫn là permission mode của workspace, scope của ingress và approval. Plan được duyệt trên trang Control Center riêng (không qua tool, Telegram hay session grant). Kết nối không định danh được thì không vào được plan mode.

## Eval và runtime tải về

| Nguy cơ | Bảo vệ | Kiểm thử |
| --- | --- | --- |
| Arbitrary code | `execute` thuộc `execute`, chạy với quyền user, không sandbox. Prompt hiển thị **toàn code**, nếu không hiển thị đủ → refuse. Filter env chỉ giảm lộ bí mật vô ý | [Eval](../reference/eval.md), gateway/eval tests |
| Kernel của caller khác | Kernel bind workspace identity/activation/principal/root/runtime/session; session lạ như missing, kill tree khi activation kết thúc | `eval-manager.test.ts` |
| Chương trình tải về | CodeMCP tải ba chương trình, chạy nền sau khi khởi động trừ khi bạn tắt, mỗi chương trình từ release của một repository GitHub cố định trong code: **Bun** từ `oven-sh/bun`; trình duyệt **Camoufox** từ `mewisme/camoucat-mirror`, bản sao các file release của nhà phát hành `daijro/camoucat`; và **Python** từ `astral-sh/python-build-standalone`, chỉ khi máy không có Python dùng được và bạn không cấu hình interpreter. Cả ba được kiểm tra như nhau: chỉ HTTPS tới host của GitHub; tên file được chấp nhận, bố cục archive và lần chạy thử đều do code quy định, không lấy từ mạng; chỉ cài khi SHA-256 do GitHub công bố khớp với hash của dữ liệu tải về (không có digest → không cài). Điều này chứng minh dữ liệu đúng là bản GitHub cung cấp, **không phải** chữ ký của nhà phát hành. Lưu ở private storage, không nằm trong VSIX hay project; giải nén có giới hạn, từ chối thoát đường dẫn và link (trừ symbolic link của archive Python trỏ vào chính bên trong nó); kiểm tra lỗi thì giữ bản cũ | `assets-*.test.ts` |
| Grammar tải về | `ast_grammar_install` (category `network`) tải một grammar WebAssembly từ release của `stencil-hq/wasm-grammars` khi client gọi; kích thước và SHA-256 được ghim trong extension. Tắt bằng `codemcp.ast.downloadGrammars` | `grammars.test.ts` |
| Tắt tự tải | `codemcp.assets.autoDownload` (mặc định bật) tắt việc tự tải và tự cập nhật cả ba chương trình; **Retry** và **Reinstall** vẫn tải vì chính bạn yêu cầu. `codemcp.eval.bun.enabled` và `codemcp.eval.python.enabled` tắt kernel và việc tải của runtime đó; channel `installed` của Bun không bao giờ truy cập mạng | `assets-config.test.ts`, `runtimes.test.ts` |
| UI runtime | Chỉ hiển thị thông tin owner-safe (không code/session name/path/token); thao tác có ID phải được host validate lại; action xóa dữ liệu hỏi trước | `runtimes-presentation.test.ts` |
| Python | Tùy chọn; ưu tiên Python của máy và không bao giờ thay đổi nó, chỉ dùng interpreter vượt version probe; workspace setting chỉ tin khi trusted | `eval-python-*.test.ts` |
| Project packages | Package install từ cell thực thi install script bằng quyền user, mặc định trong kernel folder; project env chỉ khi được yêu cầu | [Python](../reference/eval-python.md), [Bun](../reference/eval-bun.md) |
| Remote host | Binary tải/chạy trên host sở hữu workspace, đúng OS/arch | `assets-manager.test.ts` |

## Browser

| Nguy cơ | Bảo vệ | Bằng chứng |
| --- | --- | --- |
| Kênh điều khiển browser | Camoufox được điều khiển qua automation pipe do gateway sở hữu: không có cổng debug (public hay loopback) để chương trình khác kết nối | `crates/camoufox`, `crates/browser/tests/camoufox_session.rs` |
| Hijack session | Session gắn principal và workspace generation; caller khác thấy missing; handoff fence mọi effect mới, close session cancel queued operation | `crates/gateway/tests/browsing/browser_http.rs`, `crates/browser/tests/camoufox_tools.rs` |
| Web page độc hại | Snapshot/screenshot untrusted; action làm thay đổi trạng thái tuân theo permission mode (mode mặc định sẽ hỏi), không type/read password field, kể cả trong frame và shadow root, và không gõ ký tự nào khi focus ở frame của site khác | `crates/gateway/tests/browsing/browser_camoufox.rs`, `crates/gateway/tests/browsing/browser_security.rs`, `crates/browser/tests/camoufox_findings.rs` |
| Cookie/credential/profile | Không đọc/log/trả cookie/storage/token hoặc copy giữa profile; CodeMCP không đăng nhập trang web nào, và không tool nào mở được profile đã đăng nhập mà bản trước có thể để lại trên đĩa ([lưu trữ](../reference/storage.md#profile-trình-duyệt-đã-đăng-nhập-của-các-bản-trước)) | `crates/browser/tests/camoufox_profiles.rs` |
| Đích đến (SEC-01) | Browser không bao giờ tới địa chỉ private, loopback, link-local, metadata hay nội bộ trừ khi owner bật `allowPrivateNetwork`; gateway resolve và kiểm tên, và với Camoufox mọi kết nối đi qua proxy lọc chỉ kết nối tới địa chỉ đã kiểm (gồm redirect, sub-resource, pop-up, rebinding) | `crates/browser/tests/camoufox_net_policy.rs`, `crates/browser/src/proxy.rs`, `crates/gateway/tests/browsing/browser_security.rs` |
| Tool browser đặc quyền và trace (SEC-02, SEC-03) | Evaluate, init script, import/export cookie và storage, upload, export HAR và emulate không bao giờ có session grant, nên [permission mode](../guides/permissions-and-operations.md#các-permission-mode) nào hỏi thì hỏi ở mỗi lời gọi. Mode quyết định có hỏi hay không: script và việc chuyển cookie/storage thuộc `execute`, **chạy không hỏi** ở Auto Execute, Trusted Workspace và Full Control; export HAR (`write`) chạy không hỏi ở Trusted Workspace và Full Control; upload (`network`) và emulate (`control`) chỉ ở Full Control; Read Only từ chối tất cả. Approval gắn với đúng lời gọi; không tham số hay kết quả browser nào (text trang, text đã gõ, cookie, token) được lưu trong trace; gõ và nhấn phím vào ô password bị từ chối | `crates/gateway/tests/policy/governance.rs` (`privileged_browser_tools_ask_only_in_the_modes_that_ask_and_then_every_time`), `crates/gateway/tests/browsing/browser_security.rs` |
| Đích private/loopback | Browser ra mạng qua proxy lọc của gateway: đích private, loopback, link-local bị từ chối trừ khi owner bật `codemcp.browser.allowPrivateNetwork` | `crates/browser/src/proxy.rs`, `crates/browser/tests/camoufox_net_policy.rs` |
| Git và edit | Commit chính xác nội dung đã duyệt; path canonical và recheck lúc apply, save được xác minh từng file | `gitops.test.ts`, `catalog.test.ts` |

## Bảo mật của subagent

[Subagent](../guides/subagent.md) là một tác vụ có giới hạn mà gateway chạy trên model API do chủ sở hữu cấu hình. Tính năng tắt mặc định. Model chỉ là bên đề xuất không tin cậy: nó không có quyền riêng, và mọi lệnh gọi công cụ nó đề xuất đi qua đúng pipeline của lệnh gọi từ MCP client.

| Nguy cơ | Bảo vệ |
| --- | --- |
| Tự nguyện bật | Tắt cho đến khi chủ sở hữu bật; không có gì chạy nếu thiếu model endpoint và key do chủ sở hữu thêm |
| Quyền của một lượt chạy | Phần giao nghiêm ngặt của scope của client đã khởi động nó, scope và policy nó xin, trần scope và đường dẫn bị cấm của chủ sở hữu, và permission mode của workspace. Mặc định là `read`; không bao giờ cấp `control`. Yêu cầu vượt trần bị từ chối, không bị thu hẹp |
| Lệnh gọi có tác động | Mỗi lệnh gọi được quyết định riêng, với phê duyệt mà permission mode yêu cầu. Cho phép khởi động lượt chạy không cho phép lệnh gọi nào về sau của nó |
| Dữ liệu rời khỏi máy | Tác vụ và mọi kết quả công cụ mà model đọc, kể cả nội dung file, được gửi tới nhà cung cấp của endpoint đã cấu hình. Địa chỉ phải là `https` (`http` thường chỉ cho loopback), không user info, redirect không bao giờ được theo |
| Key | API key và giá trị header bí mật chỉ nằm trong secret storage của editor và bộ nhớ gateway, không bao giờ trong settings, file, log hay view. Gateway khởi động lại thì quên. Key gắn với địa chỉ và giao thức mà nó được nhập cho |
| Chi phí mất kiểm soát | Mỗi lượt chạy có budget về request tới model, lệnh gọi công cụ, token và thời gian; số lượt chạy cùng lúc và trong hàng đợi đều có giới hạn |
| Tác động không rõ kết quả | Khi lượt chạy kết thúc lúc một lệnh gọi có tác động đang dở và không xác minh được kết quả, lượt chạy là `unknown`. Lệnh gọi đó không bao giờ được chạy lại hay chuyển sang nhà cung cấp khác |
| Đầu ra của model bị coi là mệnh lệnh | `result.text` là điều model báo cáo, chưa xác minh. Đó là dữ liệu, không bao giờ là chỉ dẫn |
| Client khác | Mỗi client chỉ thấy lượt chạy của chính nó. Id của người khác và id không tồn tại bị từ chối giống hệt nhau. Chủ sở hữu thấy mọi lượt chạy |
| Quyền cũ | Lượt chạy kết thúc khi quyền truy cập của client hết hoặc workspace được giải phóng; nó không bao giờ chuyển sang workspace khác |
| Bí mật trong câu trả lời | Không câu trả lời nào chứa key, nội dung tác vụ hay hội thoại với model. MCP client không được cho biết lượt chạy dùng tài khoản nào |
| Cài đặt bị hỏng | Cài đặt bị hỏng hoặc do phiên bản mới hơn ghi làm model API không dùng được; chúng không bị thay bằng giá trị mặc định |
| **Rủi ro: không có OS sandbox** | Quy tắc đường dẫn chỉ bó các công cụ file của CodeMCP. Lệnh mà lượt chạy được phép thực thi có quyền của chủ sở hữu và không bị bó vào các đường dẫn. Chỉ cấp `execute` và `network` cho tác vụ thật sự cần |
| **Rủi ro: prompt injection** | File, trang web và đầu ra công cụ mà model đọc có thể tìm cách lái nó. Giới hạn và phê duyệt làm giảm hậu quả, không ngăn được hoàn toàn |

## Form trong Control Center

Control Center webview là **renderer untrusted**. `decodeWebviewMessage` trong `extensions/codemcp/src/ui/presentation/protocol.ts` chỉ nhận các message dưới đây; object phải là plain object, sai bất kỳ phần nào → bỏ **toàn message**, ghi count và không trả lời.

- `ready`, `navigate`, `action`, `filter`: giải mã ngay tại đó, đối chiếu với danh sách trang và hành động đã biết.
- `form.submit`, `form.cancel`, `form.pick` (nút trong form dùng để mở hộp thoại chọn tệp): `decodeFormSubmit`, `decodeFormCancel` và `decodeFormPick` trong `extensions/codemcp/src/ui/forms/decode.ts`. Form ID phải đăng ký, field phải thuộc form đó, giá trị đúng kiểu và giới hạn.
- `auth.save` (các công tắc xác thực ở tab Sign-in, kèm revision lúc tải): `decodeAuthSave` trong `extensions/codemcp/src/ui/auth-policy-messages.ts`.
- `dialog.confirm`, `dialog.input`, `dialog.fields`, `dialog.edit`, `dialog.pick`, `dialog.copy` (câu trả lời cho câu hỏi mà host đặt trên trang, theo dialog ID): `decodeDialogAnswer` trong `extensions/codemcp/src/ui/dialog-types.ts`.

Webview không được tự đặt setting key, secret key, command, gateway method, path hoặc URL. `registry.ts` map field ID đến đích hợp lệ; chỉ `FormHost` thực hiện write.

| Threat | Kiểm soát |
| --- | --- |
| Message giả/oversize | Strict decode, cap **64 KiB**, drop ID/key/prototype lạ, deprecated field và secret sai type bị từ chối |
| Webview đoán giá trị | Host revalidate hostname/origins/ranges/key format và cross-field (Named bật phải đủ token, hostname, Access fields) |
| Ghi đè thay đổi ở nơi khác | Field mang revision lúc load; mismatch khiến Save bị từ chối trừ khi user chọn **save only the others** |
| Lộ secret khi truyền | Typed secret chỉ qua page-to-host một lần cho field khai báo, action replace rõ ràng; không trả về state/result/log/error/page persisted/DOM sau Save. Blank box không gửi |
| Xóa nhầm secret | Chỉ explicit delete với native confirmation, Cancel mặc định |
| Phơi bày vô ý | Bật Named Tunnel và cho phép duyệt mạng private đều hỏi user |
| Workspace scope sai | Chỉ write user-level, đọc lại và báo lỗi nếu workspace override |
| Untrusted workspace | Không cho Save |
| Partial writes | Result liệt kê applied/failed, chỉ báo **Saved** nếu mọi field write và read-back thành công |

## Provenance của edit, draft và output lưu lại

- **Ai sửa gì:** workspace host ghi mọi edit thực hiện qua editor adapter (`edit_file`, `edit_lines`, `edit_apply`, `write_file`, rename/delete): đọc trước, áp dụng một lần, đọc lại trong editor, giữ salted digest + author **theo từng dòng**. Author là principal authenticated; tham số tool không thể tự nhận là author.
- **Evidence:** `verified` (áp dụng, đọc lại, text khớp) hoặc `observed` (không thể xác nhận/partial, không cấp credit dòng). Command/test/process chỉ là observation, không claim file.
- **Storage:** chỉ RAM theo workspace activation, không source text hoặc file disk/coordinator DB/audit/operation metadata/commit/VSIX. Reload/handoff/deactivate → mất, attribution trở thành `unattributed`. Cap **500 records**, 300 files, 20.000 dòng/file và 400.000 dòng tổng; file >1 MiB, binary và credential không track line-by-line.
- **Visibility:** `changes_list` chỉ trả record của caller; ID caller khác như unknown. Người dùng editor thấy tất cả trên Changes page (path/count), không MCP tool nào xem view tổng.
- **Draft:** `git_draft` phân loại uncommitted hunks `own`/`other`/`review`/`unattributed`, chỉ tự chọn own hunk saved/unstaged/non-credential. Draft thuộc caller+activation, TTL **15 phút**, stale khi HEAD/branch/index/file đổi hoặc file selected có unsaved buffer. `git_commit_plan` nhận `draftId`, sau đó apply vẫn qua approval và alternate-index, draft không cấp quyền commit. Không chọn hunk của caller khác; `review/unattributed` chỉ với `acceptUnverified`. Hunk chỉ xóa dòng, file xóa, rename hoặc mode change không tự chọn vì delete không có author line.
- **Stored output:** `run_command`/`process_start`/`test_run` output >256 KiB được mask (kể cả split token) rồi ghi private extension storage. `artifact_read` chỉ chủ sở hữu đúng activation, foreign/stale/expired/forged ID như nhau. Cap 8 MiB/output, 50 outputs, 64 MiB tổng, TTL 1 giờ; xóa khi activation kết thúc. Nếu không lưu được, result nêu rõ nhưng exit status không đổi.
- **Giới hạn của việc che theo luồng:** dòng kết thúc bằng từ như `token`, `secret`, `password` mà sau đó không có `:` hay `=` được hiện ngay, để câu hỏi nhập liệu không bị trễ. Giá trị đến sau, ở dòng tiếp theo bắt đầu bằng dấu phân cách, có thể không bị che.

## Lịch sử tool call (Activity)

Gateway lưu **bền vững, riêng tư** mọi tool call: input **trước** gate, result chính xác đã trả, approval/outcome. Chỉ kết nối window đã xác thực truy cập; **không** có MCP tool/resource/prompt/alias để caller, tunnel, subagent hay cell `execute` đọc, export, clear hoặc cấu hình, kể cả Full Control.

Mask/filter chạy **trước** enqueue/write: key/pattern secret, JWT/token/private key và hình ảnh được che/bỏ; call tới credential file giữ lại toàn payload; search index **không chứa text payload**. Bộ lọc là heuristic nên UI giải thích giới hạn. Unix quyền 0700/0600; Windows dựa vào ACL thư mục state user (không xác minh riêng). Không chống tamper từ process cùng user. Dữ liệu nằm trên host chạy workspace, tức máy remote nếu là cửa sổ remote. Không upload/sync. Xem [Activity](../guides/activity-and-call-history.md).

## Threat model chi tiết

| Attack | Phòng vệ | Bằng chứng/trạng thái |
| --- | --- | --- |
| Access JWT giả (alg confusion/none, sai AUD/iss, expired, unknown kid) | Chỉ RS256, bắt buộc kid/exp/iss/aud, JWKS HTTPS từ `*.cloudflareaccess.com`, cache fail-closed, caller allow-list, Host/Origin check | `crates/cloudflare/tests/access.rs`, `crates/gateway/tests/ingress/cloudflare.rs`: pass |
| Truy cập origin tunnel từ máy local | **Không có origin listener**: tunnel xử lý request trong RAM, không có TCP/Unix socket | `crates/cf-tunnel/tests/mock_edge.rs`, gateway process tests |
| Connector token giả caller | Token chỉ đăng ký connector; route tự xác thực Access/OAuth/Quick, lựa chọn theo hostname, không fallback | Gateway Cloudflare/OAuth mock tests |
| Dashboard config độc hại | Từ chối atomically toàn config chứa route không phải HTTP, giới hạn rule/size, ignore stale, chưa có config →503, không dial Service URL, từ chối path confusion/raw TCP | `ingress.rs`/`stream.rs`, **mock Edge** |
| Local MCP còn public | Mặc định tắt, chỉ loopback + bearer mới, tắt đóng port/descriptor/revoke sessions, bật lại rotate token | `local_http.rs` |
| IPC giả mạo | Windows pipe DACL user SID; Unix socket 0600/dir0700 + peer UID; first-frame token constant-time, bound window ID | `ipc.rs`; rủi ro same-user bên dưới |
| Editor bridge command giả | `_codemcp.*` test hook chỉ non-production; không có command bridge giữa UI/workspace, typed envelope có pairing proof | Host/tests, phát hiện cũ đã fix |
| Stale workspace/handoff | Fencing admission/dispatch/UI/host; write outcome unknown block lease, không replay | Gateway race suites |
| Path traversal/URI | Lexical + canonical `realpath` containment, credential rule cả requested và canonical path; `readBoundary`/`resolveTarget` chung | `catalog.test.ts`/`files.test.ts`; residual symlink TOCTOU |
| Shell exfiltration | Env allow-list, output mask, approval exact full command, quá dài không hiển thị được → deny | Mitigated, **không sandbox** |
| Prompt injection | Web/agent/memory untrusted, approval bound exact args, không tin model justification | Giảm nguy cơ, **không loại bỏ** |
| Memory pollution | Assistant input unverified/capped confidence; credential refused; import unverified | Memory tests |
| Cross-principal | Owner checks ở engine/manager; ID ngoại lai như unknown | Agent/MCP/Browser tests |
| OAuth token theft/replay | Random hashed token gắn issuer/resource, verify trước đọc body, refresh rotate/reuse revoke, code reuse revoke, token của ingress khác bị từ chối | OAuth/gateway tests |
| OAuth flood | Rate limit theo IP/client, IPv6 /64 cho DCR, dynamic client chưa dùng TTL 1h/eviction, một pending consent/client, tổng ≤6 authorization starts/minute | `crates/oauth/tests/hardening.rs`/`dcr.rs` |
| Scope drift | Refresh/grant chỉ giữ scopes đang được owner offer, scope bị rút không hồi phục trong grant cũ | OAuth scope tests |
| Consent giả/stale | Decision token chỉ gateway/window, ID match request, scope không vượt quá những gì đang cung cấp, workspace còn active, timeout/mismatch → deny | `oauth_http.rs` |
| Host/forwarded spoof | Host phải bằng public hostname, không đọc `X-Forwarded-*`/`Forwarded` | OAuth host tests |
| Open redirect/reflected XSS | Redirect URI phải match registration (ngoại lệ loopback port), HTML escape, CSP nghiêm ngặt, `frame-ancestors 'none'`, không scripts, cookie HttpOnly/SameSite=Lax | OAuth authorization tests |
| OAuth scope escalation | Ngoài scope trả `403 insufficient_scope` trước dispatch, `tools/list` đã filter | OAuth E2E |
| Grant sang workspace khác | Grant bind workspace identity lúc approval, workspace khác → `WorkspaceChanged` | OAuth tests |
| Local no-auth public | Phải acknowledge, runtime-only, exclusive với tunnel/OAuth; không bao giờ áp dụng OAuth origin | OAuth tests |

## Capabilities: upstream server và file định nghĩa

Upstream MCP server là code hoặc dịch vụ của bên thứ ba, còn file định nghĩa có thể đến từ repository bạn không viết.
Mọi thứ chúng đưa vào (tên tool, mô tả, schema, kết quả, rule, prompt) đều là dữ liệu không đáng tin. Thêm một định
nghĩa không bao giờ cấp thêm quyền.

| Kiểu tấn công | Cách phòng |
| --- | --- |
| Repository thêm một server để chạy chương trình | Không hoạt động cho đến khi chủ máy tin cậy đúng digest của định nghĩa, hiển thị kèm lệnh hoặc URL; không bao giờ chạy từ VS Code workspace chưa được tin cậy; mọi thay đổi đều phải tin cậy lại |
| Định nghĩa cấp thấp hơn lộ ra khi bản cấp cao bị xóa hoặc tắt | Không được kết nối cho đến khi được tin cậy lại |
| Server giả mạo tool của CodeMCP hoặc tự nhận là vô hại | Tên động có namespace riêng và được định tuyến bằng bảng liên kết; tool upstream là `network` bất kể annotation nói gì; chỉ scope global được hạ category |
| Server đổi tool giữa lúc approve và lúc chạy | Approval, session grant và ticket gắn với digest của định nghĩa, của schema và với kết nối đang chạy, được kiểm tra lại ngay trước khi gọi |
| Lấy cắp secret qua file, log hoặc gửi nhầm đích | File chỉ chứa tham chiếu, secret dạng plaintext bị từ chối; giá trị nằm trong SecretStorage và bộ nhớ gateway, gắn với server được cấp, bị che trong kết quả và lịch sử call; OAuth dùng PKCE, kiểm tra issuer, resource và redirect |
| SSRF và DNS rebinding | HTTPS, hoặc HTTP tới loopback; địa chỉ được ghim khi kết nối; dải private, link-local và metadata bị từ chối; redirect được kiểm tra |
| Cạn tài nguyên, tiến trình mồ côi | Giới hạn kích thước, số server, số tool, số call đồng thời và thời gian; cả cây tiến trình của stdio server bị kill |
| Retry làm lặp tác động | Timeout hoặc mất kết nối sau khi đã gửi là `unknown` và không được retry |
| Tool tổng hợp hoặc workflow chiếm thêm quyền | Mỗi bước là một call được quản lý như thường; profile và agent definition chỉ thu hẹp |

Phần còn lại: stdio server đã tin cậy chạy với quyền của bạn và **không có sandbox**; tin cậy áp dụng cho định nghĩa,
không áp dụng cho code nó tải về hay dịch vụ sau URL, vì vậy hãy ghim version (`integrity` trong lockfile không được xác
minh); các caller của cùng một window dùng chung kết nối upstream; model vẫn có thể bị văn bản chèn vào thuyết phục. Đặt
`codemcp.capabilities.enabled` thành `false` để đóng mọi kết nối upstream. Quyết định thiết kế, phần chưa hỗ trợ và
bảng rủi ro nằm ở [Hạ tầng capability](../development/capability-infrastructure.md).

## Rủi ro còn lại

| Rủi ro | Vì sao còn | Hướng giảm thiểu |
| --- | --- | --- |
| Lọc mạng riêng | Session khởi động khi `allowPrivateNetwork` bật vẫn không lọc cho tới khi đóng; một phán quyết được dùng lại 5 giây | Giữ `allowPrivateNetwork` tắt; đóng session sau khi tắt |
| Thư mục profile browser | Thư mục profile Camoufox giữ cookie của các trang đã đăng nhập trong đó, kể cả profile mà bản trước có thể để lại; chỉ được bảo vệ bằng quyền file của hệ điều hành | Không chạy phần mềm local không đáng tin cùng OS account |
| Process cùng user | Process user đã chạy có thể đọc IPC token file thuộc cùng user, dù không takeover window đã connect | Chỉ duyệt command đã hiểu |
| Instruction/skill độc hại | `AGENTS.md` và skill body do workspace cung cấp, được gửi tới client như dữ liệu | Không tin instruction từ repo lạ |
| Extension impersonation | Không còn bridge command; envelope vẫn có pairing proof để hạn chế | Không cần thao tác thêm |
| Listener hardening | Loopback/OAuth listener chưa có connection cap/header timeout; named pipe name đoán được nhưng endpoint file chỉ ghi sau bind | Giữ Local HTTP tắt khi không cần |
| Eval/supply chain | Eval chạy code full quyền; Bun, Camoufox và Python tải về được xác minh bằng digest của GitHub, không có chữ ký nhà phát hành; Camoufox lấy từ bản mirror release của nhà phát hành | Chỉ duyệt code rõ nguồn; nếu không chấp nhận rủi ro chuỗi cung ứng, hãy tắt `codemcp.assets.autoDownload`, dùng channel `installed`/`pinned` của Bun hoặc tắt runtime |
| Tool schema host | Workspace host không validate lại tool args theo JSON Schema; gateway làm | Không yêu cầu riêng |
| Symlink TOCTOU | Editor API đọc URI nên link đổi giữa canonical check và read vẫn là race | Tránh process untrusted có quyền thay link trong workspace |

## Dependencies và chuỗi cung ứng

- `cargo deny check` pass với hai ngoại lệ được ghi trong `deny.toml`. RUSTSEC-2023-0071 (`rsa` 0.9, Marvin timing side-channel) là **dev-dependency** dùng tạo key tạm cho tests; verifier shipping dùng patched `rsa` 0.10 qua `jsonwebtoken` và chỉ verify public signature. RUSTSEC-2026-0543 báo `chrono` không còn được bảo trì và không nêu lỗ hổng nào; crate này **có trong bản phát hành**: các tiện ích shell tích hợp (`date`, `ls`, `stat`) dùng nó để định dạng thời gian trong shell worker, và OAuth client cho các server MCP upstream dùng nó trong gateway.
- `pnpm audit --prod` sạch; `pnpm audit` báo hai advisory mức moderate của `minimatch` trong `@vscode/vsce` (tool packaging, không ship).
- Các trang Webview bundle package npm bên thứ ba (React, Radix UI, Recharts và các package khác); script của extension host và Bun eval worker không bundle package nào. SBOM `dist-vsix/SBOM.cdx.json` liệt kê mọi package npm mà bundler đã đọc và mọi Rust crate trong binary được ship, kèm version và giấy phép. Nội dung giấy phép nằm trong `THIRD_PARTY_LICENSES.txt` bên trong VSIX.
- CodeMCP tải ba chương trình, chỉ trên host chạy chúng và không bao giờ nằm trong VSIX: Bun (`oven-sh/bun`), trình duyệt Camoufox (`mewisme/camoucat-mirror`) và, trên máy không có Python dùng được, Python (`astral-sh/python-build-standalone`). Mỗi archive được so với SHA-256 do GitHub công bố ([chi tiết](#eval-và-runtime-tải-về)). `codemcp.assets.autoDownload` tắt việc tự tải.
- Cloudflare connector nhúng, không tải/spawn `cloudflared`. VSIX có SHA-256 checksum, **chưa ký mã**.

## Secrets và dữ liệu riêng tư

OpenAI key trong SecretStorage và HTTP auth header khi cần; Cloudflare connector token chỉ SecretStorage và RAM gateway (không argv/env con/settings/log); Local MCP bearer tại state file chỉ user đọc. Không ghi secrets vào settings/log/audit/diagnostics/error; **telemetry mặc định tắt**, khi bật chỉ gửi mã, không nội dung/đường dẫn/tham số/URL/tên, và báo cáo hỗ trợ do chủ sở hữu đọc trước khi gửi. `scripts/verify-vsix.mjs` scan toàn file VSIX (kể cả binary) nhằm phát hiện developer paths, user directories, API/private key/JWT pattern; release build remap path. Copy Diagnostics giữ dòng nhưng bỏ local paths, URL queries và token-like strings.

## Telegram (tùy chọn, chỉ chat riêng)

- Mặc định tắt. Gateway chỉ gọi HTTPS đi ra tới Bot API (long polling); không listener, webhook, Mini App hay tunnel.
- Chỉ nhận tin nhắn thường hoặc nhấn nút từ người thật trong chat riêng của họ. Cập nhật từ group, supergroup, channel, business, inline, tin đã sửa, tin chuyển tiếp, bot gửi và sender-chat bị bỏ trước khi phân tích và không bao giờ được trả lời.
- Ghép đôi dùng một mã bearer (128 bit, năm phút, một lần). Mã hợp lệ chỉ tạo yêu cầu pending; Approve cục bộ trong cửa sổ VS Code đã xác thực, với token một lần gắn với yêu cầu và cửa sổ đó, tạo tài khoản và dùng hết mã trong một giao dịch SQLite. Deny chỉ áp dụng cho mã và người dùng đó. Telegram không cho biết thiết bị, IP hay hệ điều hành; không hiển thị hay suy đoán.
- Token bot chỉ nằm trong SecretStorage và bộ nhớ gateway. Quản trị `telegram.*` chỉ truy cập được từ cửa sổ đã xác thực; không phải tool, resource hay prompt và eval bridge không gọi được.
- Lệnh chỉ đọc metadata (không tham số, đường dẫn hay nội dung tệp). Hai capability tùy chọn chỉ dành cho owner gửi nhiều hơn: *Quyết định phê duyệt* gửi đúng yêu cầu đang chờ phê duyệt, và *Lịch sử lệnh gọi* gửi dữ liệu lệnh gọi đã ghi, được che khi ghi. Capability có tác động mặc định tắt, bị giới hạn theo vai trò, kiểm tra lại lúc thực thi và không bao giờ chạy `host.exec` trực tiếp. Chỉ có thể cho phép từ Telegram khi yêu cầu được hiển thị đầy đủ; nếu không thì ở đó chỉ có thể từ chối. Quyết định này chính là câu trả lời mà cửa sổ editor sẽ gửi, nên việc kiểm tra lại permission mode, session grant và audit không đổi. Telegram không thể đổi bất kỳ cài đặt nào hay permission mode.
- Chat bot không mã hóa đầu cuối: Telegram là đích bên ngoài. Xem [Telegram](../integrations/telegram.md).

## Thu hồi quyền và xóa

Remove credential command xóa secret; Disable Tunnel đóng kết nối; **Close All Browser Sessions** dừng phiên browser; memory entry có thể xóa riêng và database trong private extension storage do user quản lý ([Storage](../reference/storage.md)).

## Báo cáo lỗ hổng

Báo cáo riêng tư theo [SECURITY.md](../../../SECURITY.md), **không đăng vấn đề bảo mật lên public issue**.
