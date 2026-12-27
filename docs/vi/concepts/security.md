# Bảo mật CodeMCP

**Ngôn ngữ:** [English](../../concepts/security.md) · **Tiếng Việt**.

CodeMCP mở quyền truy cập **một workspace VS Code** cho MCP client, có thể từ Internet qua tunnel. Đây là một bề mặt thực thi dành cho người dùng thật. Tài liệu mô tả **threat model**, những gì được bảo vệ, phạm vi kiểm thử và rủi ro còn lại.

## Đây không phải là gì?

**Workspace Trust, path containment và approvals là chính sách, không phải OS sandbox.** Khi người dùng duyệt shell command, chương trình chạy bằng toàn bộ quyền của user và có thể đọc, ghi hoặc gửi bất kỳ dữ liệu nào user truy cập được. Chat task thông thường không tự mở chương trình, không có quyền file system; provider reply là dữ liệu **không tin cậy**. Không thể đảm bảo kill process trên remote host khi mất kết nối. Tương tự `execute` thực thi code bằng quyền user, không sandbox ([Eval](../reference/eval.md)).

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
| Nâng quyền bằng mode | Mode chỉ chọn ask/auto/deny **sau** authentication/scopes/Trust/owner/validate/review/rate limit. Full Control không mở rộng scope tunnel/key, không bỏ review, credential-file protection hoặc audit | `crates/gateway/src/policy.rs`, `tests/governance.rs` |
| Quyền stale/suy diễn | Mặc định Ask for Approval, lưu theo workspace, không suy ra từ grant. Đổi mode được ghi atomically trước rồi kết thúc session grants; prompt cũ không tự được duyệt và mode mới deny vẫn thắng | `governance.rs` race/restart tests |
| Stop công việc người khác | Chỉ holder window qua IPC local; remote client không có quyền dừng; debug session của user không bị dừng; ID activation khác như unknown | `tests/runtime/operations.rs`, `operations.test.ts` |
| Báo stop thành công giả | Requested chưa phải confirmed, outcome unknown vẫn block đến khi user reconcile | Operations/coordinator journal tests |
| Prompt không đủ chi tiết | Thiếu, cắt hoặc quá lớn → deny; detail webview chỉ nhận quyết định qua extension host, không chấp nhận message giả | `approval-detail.test.ts` |

## Trang approval và OAuth consent

Câu hỏi cấp quyền hoặc cho phép effect được hiển thị bằng **trang có theme và CSP nghiêm ngặt** mở trực tiếp trong UI window: tool approval và OAuth consent. **Không có toast hoặc Quick Pick chặn ở trước**, chúng cũng không thể tự quyết định. Notification chỉ báo outcome; Control Center có thể khởi động flow nhưng **không tự approve**. Nếu subject không hiển thị đầy đủ hoặc trang không thể mở thì **Deny**. Xem [Editor UI](../guides/editor-ui.md), [OAuth](../connections/oauth.md), [Native UX](../development/native-ux.md).

## Plan mode

Plan mode (`plan_mode_enter`) giới hạn đúng một session MCP chính: chỉ đọc, sửa work plan và agent nghiên cứu chỉ-đọc. Đây là **rào chắn hợp tác, không phải ranh giới chống client thù địch**: dấu hội thoại (`openai/session`) là metadata do client gửi, và client kết nối lại bằng `Mcp-Session-Id` mới sẽ có session mới không bị giới hạn. Ranh giới vẫn là permission mode của workspace, scope của ingress và approval. Plan được duyệt trên trang Control Center riêng (không qua tool, Telegram hay session grant). Khi có managed agent đang chờ claim, một session chưa bind không phân biệt được với child chưa claim nên cần main attestation hoặc owner enroll; managed child không bao giờ sửa plan. Kết nối không định danh được thì không vào được plan mode.

## Eval và runtime tải về

| Nguy cơ | Bảo vệ | Kiểm thử |
| --- | --- | --- |
| Arbitrary code | `execute` thuộc `execute`, chạy với quyền user, không sandbox. Prompt hiển thị **toàn code**, nếu không hiển thị đủ → refuse. Filter env chỉ giảm lộ bí mật vô ý | [Eval](../reference/eval.md), gateway/eval tests |
| Kernel của caller khác | Kernel bind workspace identity/activation/principal/agent attempt/root/runtime/session; session lạ như missing, kill tree khi activation kết thúc | `eval-manager.test.ts` |
| Bun supply chain | Bun là chương trình duy nhất CodeMCP tự tải: release chính thức `oven-sh/bun` từ GitHub HTTPS, file/format/smoke check từ code, SHA-256 GitHub khớp **trước** atomic install; không digest → không cài. Đây không phải chữ ký publisher. Private storage, không đóng VSIX/project, extraction giới hạn và từ chối symlink/path escape, lỗi giữ bản cũ | `assets-*.test.ts` |
| Tắt tự tải | `codemcp.assets.autoDownload` tắt auto download; `codemcp.eval.bun.enabled` tắt kernel/download, channel `installed` không truy cập mạng | `assets-config.test.ts`, `runtimes.test.ts` |
| UI runtime | Chỉ hiển thị thông tin owner-safe (không code/session name/path/token); thao tác có ID phải được host validate lại; action xóa dữ liệu hỏi trước | `runtimes-presentation.test.ts` |
| Python | Không tự cài, chỉ dùng interpreter vượt version probe; workspace setting chỉ tin khi trusted | `eval-python-*.test.ts` |
| Project packages | Package install từ cell thực thi install script bằng quyền user, mặc định trong kernel folder; project env chỉ khi được yêu cầu | [Python](../reference/eval-python.md), [Bun](../reference/eval-bun.md) |
| Remote host | Binary tải/chạy trên host sở hữu workspace, đúng OS/arch | `assets-manager.test.ts` |

## Browser, provider và chat task

| Nguy cơ | Bảo vệ | Bằng chứng |
| --- | --- | --- |
| Kênh điều khiển browser | Camoufox được điều khiển qua automation pipe do gateway sở hữu: không có cổng debug (public hay loopback) để chương trình khác kết nối | `crates/camoufox`, `crates/browser/tests/camoufox_session.rs` |
| Hijack session | Session gắn principal và workspace generation; caller khác thấy missing; handoff fence mọi effect mới, close session cancel queued operation | `real_browser.rs`, `browser_http.rs` |
| Web page độc hại | Snapshot/screenshot untrusted; action effectful cần approval, allowed origin chặn redirect, không type/read password field | `real_browser.rs` |
| Cookie/credential/profile | Không đọc/log/trả cookie/storage/token hoặc copy giữa profile; provider sign-in dùng storage editor hoặc profile riêng per-provider, xóa bằng **Forget** | `providers_http.rs` |
| Đích đến (SEC-01) | Browser không bao giờ tới địa chỉ private, loopback, link-local, metadata hay nội bộ trừ khi owner bật `allowPrivateNetwork`; gateway resolve và kiểm tên, và với Camoufox mọi kết nối đi qua proxy lọc chỉ kết nối tới địa chỉ đã kiểm (gồm redirect, sub-resource, pop-up, rebinding) | `crates/browser/tests/camoufox_net_policy.rs`, `crates/browser/src/proxy.rs`, `crates/gateway/tests/browsing/browser_security.rs` |
| Tool browser đặc quyền và trace (SEC-02, SEC-03) | Evaluate, init script, import/export cookie và storage, upload, HAR, emulate đều hỏi mỗi lần và không bao giờ có session grant; approval gắn với đúng lời gọi; không tham số hay kết quả browser nào (text trang, text đã gõ, cookie, token) được lưu trong trace; gõ và nhấn phím vào ô password bị từ chối | `crates/gateway/tests/browsing/browser_security.rs` |
| Đích private/loopback | Browser ra mạng qua proxy lọc của gateway: đích private, loopback, link-local bị từ chối trừ khi owner bật `codemcp.browser.allowPrivateNetwork` | `crates/browser/src/proxy.rs`, `crates/browser/tests/camoufox_net_policy.rs` |
| Chat output | Provider reply là `authority:none`, có provenance, không tự gọi tool/edit/commit/approve, không khởi động program/model API | `conversation.rs`, `agents.test.ts` |
| Terms | Chat web unattended của ChatGPT và Gemini trái điều khoản; các backend web managed opt-in là ngoại lệ do owner tự bật kèm cảnh báo, mỗi backend một lần xác nhận (đối chiếu 09/12 và 15/12/2026) | [Provider terms](provider-terms.md) |
| Git và edit | Commit chính xác nội dung đã duyệt; path canonical và recheck lúc apply, save được xác minh từng file | `gitops.test.ts`, `catalog.test.ts` |

## Managed agent security (tự động, phải opt-in)

Managed agent chạy trên các **backend** mà owner đã bật, mỗi backend đều tùy chọn và tắt mặc định: các backend web (`chatgpt-web`, `gemini-web`) là nơi CodeMCP dùng script điều khiển consumer web UI, được ghi rõ là trái điều khoản của nhà cung cấp theo câu chữ hiện hành ([Provider terms](provider-terms.md)); backend `model-api` gọi các model API mà owner cấu hình và chạy vòng lặp agent trong gateway. Mọi tool call của mọi backend đi qua một pipeline duy nhất (giới hạn, bảng delegation, policy, review, approval, audit, fencing). Test gồm `crates/gateway/tests/managed_agents/managed_logic.rs` (gateway thật với driver/tab double), `managed_flow.rs` (browser thật với local fixture), `managed_backends.rs` (migrate config, nhiều backend), `managed_native.rs` (backend model API với HTTP test server cục bộ), `crates/path-policy/tests/policy.rs` (bộ khớp đường dẫn), `crates/browser/tests/managed_profile.rs` và `crates/agents/tests/managed_*.rs` (manager, routing).

| Nguy cơ | Bảo vệ |
| --- | --- |
| Opt-in và terms | Mọi backend tắt mặc định và không cái nào bắt buộc; bật backend web cần `acknowledgeTerms:true`, không tin config enabled thiếu thời điểm acknowledgement; spawn khi tắt, chưa sẵn sàng hoặc backend không biết đều bị từ chối kèm lý do; backend không biết không bao giờ nhận prompt yếu của chat task |
| Approval spawn unattended | Mọi spawn unattended, trên backend nào, đều hiển thị AUTONOMOUS, backend, scope hiệu lực, các hạn chế, danh sách failover và toàn bộ task (task >4000 ký tự bị từ chối), không bao giờ được session grant bao phủ, và mỗi lời gọi có tác động của agent về sau hỏi lại kèm `agentId` và attempt |
| Failover có thứ tự | Mỗi backend một attempt theo thứ tự của owner, mỗi attempt có session, fencing và claim riêng; thứ tự không bao giờ nới scope (backend có trần không bao phủ scope bị bỏ qua; `gemini-web` chỉ đọc); attempt mà prompt có thể đã được nhận không bao giờ được thử lại |
| Dữ liệu ra ngoài và key (`model-api`) | Task và mọi kết quả tool agent đọc, kể cả nội dung file, được gửi tới host của endpoint: approval nêu tên host và model. Địa chỉ phải `https` (`http` thường chỉ cho loopback), không user info, redirect không bao giờ được theo. API key và giá trị header bí mật chỉ nằm trong secret storage của editor và bộ nhớ gateway (không bao giờ trong settings, SQLite, log hay view); gateway restart thì quên. Budget (request, tool call, token, thời gian) bắt buộc và có giới hạn cứng; trần scope của endpoint mặc định `read` và không bao giờ gồm `control` |
| Policy của agent | Allow/deny tool và đường dẫn theo từng agent cố định khi spawn, hiển thị trong approval, gateway thực thi mỗi lời gọi và host thực thi ở biên file (đường dẫn chuẩn hóa sau khi resolve symlink, rename cần quyền ghi cả hai đầu, edit nhiều file bị từ chối toàn bộ); child không bao giờ rộng hơn parent; `pathDeny` của owner áp dụng cho mọi agent; tool không thể bó vào đường dẫn (lệnh, process, test, debug, trình duyệt) bị từ chối khi đã đặt paths |
| Claim trong tiến trình (`model-api`) | Agent claim bằng session riêng trước lời gọi đầu tiên nên model không bỏ qua được claim; model chỉ thấy các tool mà scope và policy cho phép |
| Claim spoof/replay/oracle | Secret 256-bit dùng **một lần**, chỉ lưu hash, atomic compare-and-consume, một `(principal,session)` mỗi attempt, lỗi giống nhau `claim rejected`; không nhận stateless, parent session, session đang bind khác. Secret chỉ truyền trong typed bootstrap |
| Child mở rộng quyền | Authority suy ra **mỗi call** từ stored state, bảng `managed_authority.rs` phân loại mọi tool, scopes là subset của parent, không delegate `control`, kiểm tra workspace/generation trước dispatch; child fenced/finished không bao giờ lấy lại quyền parent connector |
| Text web giả quyền | Chỉ `agent_complete` được chấp nhận mới hoàn tất turn và được đánh dấu `child-attested`. `lastVisibleReply` giới hạn, untrusted; page answer thiếu completion → retry rồi fail |
| Double send | Send ambiguous **không bao giờ gửi lại**; attempt retry chỉ vào Temporary Chat mới sau khi fence attempt cũ và xác minh tab đóng |
| Replay sau crash | Checkpoint và journal chỉ là hint **effects unknown**, không replay; restart đánh dấu live agent interrupted, giữ terminal result |
| Delegation mặc định | `agent_spawn` chỉ cấp `read` nếu không yêu cầu thêm; prompt hiển thị scopes thực và cảnh báo execute/network có quyền OS của owner |
| Session binding fail closed | Session đã từng bind child luôn bị coi là child; tombstone giữ ≥30 ngày sau prune. Storage/binding lookup lỗi → refuse, không biến thành owner. MCP Tasks chỉ cho owner session |
| Runaway child | Ceiling thời gian tuyệt đối tính từ claim/turn start; call của child không gia hạn. Claim từ workspace/activation khác bị từ chối **không tiêu thụ token** |
| **Rủi ro session chưa claim (một connector)** | CodeMCP chỉ có một connector cho mọi việc và thực thi quyền kiểm soát ở gateway; không có principal riêng cho agent, và bước thiết lập yêu cầu owner cho phép mọi tool của connector đó ở từng nhà cung cấp. Trước khi claim, session web có quyền thông thường của connector principal; delegated scopes và policy chỉ giới hạn **sau claim**, không phải sandbox. Giảm thiểu: claim guard (`claimGuard`, mặc định bật) yêu cầu duyệt lời gọi có tác động của session không gắn với agent nào khi agent đang chờ claim, kể cả ở Auto Execute và Trusted Workspace; Full Control không hỏi gì, nên ở chế độ đó guard không có tác dụng. Nên dùng connector chỉ `read` và permission mode Ask (Full Control bỏ qua cả guard). Managed DB reset do hỏng làm mất tombstones; child chat cũ có thể trở lại trạng thái unclaimed |
| **Rủi ro: không có OS sandbox** | Path policy chỉ bó các file tool của CodeMCP. Lệnh hay chương trình agent được phép chạy không bị bó vào các đường dẫn; agent được phép `execute` có quyền của owner cho việc đó |
| Cross-principal | ID người khác và unknown ID không phân biệt, kể cả MCP Tasks |
| Quyền stale | Đổi workspace, deactivate, mọi hình thức OAuth revoke (manual/revoke all/RFC7009 token/issuer change/token reuse) fence agent trước rồi đóng tab. Agent chạy block deactivation và có thể Stop eligible |
| Bí mật trong view | Owner/parent view **không chứa claim token/hash/prompt text** |
| Browser profile | Mỗi profile (của account agent, profile tool bền vững, profile riêng theo session) có một owner và thư mục riêng trong state của gateway; không profile nào được sao chép từ hay dùng chung với trình duyệt cá nhân; profile đang chạy giữ chế độ cửa sổ của nó; đóng tab/session không xóa profile; không đọc/ghi log cookie hoặc storage | `crates/browser/tests/camoufox_profiles.rs`, `camoufox_managed.rs` |
| Giới hạn live site | Selector ChatGPT và Gemini chưa được test tự động với live site, có thể hỏng, và endpoint model API thật cũng chưa được test; chủ tài khoản tự chịu rủi ro account/terms khi bật backend web |

Các bài test tên cụ thể và kết quả được ghi trong [bản tiếng Anh](../../concepts/security.md), `backends/web/config.rs`, `managed_logic.rs` và `managed_flow.rs`.

## Form trong Control Center

Control Center webview là **renderer untrusted**. Ngoài message allow-list `ready`/`navigate`/`action`/`filter`, nó chỉ được gửi `form.submit`/`form.cancel`. `extensions/codemcp/src/ui/forms/decode.ts` kiểm tra theo từng field: form ID phải đăng ký, field thuộc form, type/bounds đúng, plain object; sai bất kỳ phần nào → bỏ **toàn message**, ghi count. Webview không được tự đặt setting key, secret key, command, gateway method, path hoặc URL. `registry.ts` map field ID đến đích hợp lệ; chỉ `FormHost` thực hiện write.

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

Managed agent setting trong form đi qua `managed.configure` hiện có; Save **không tự start/stop/restart** managed agent.

## Provenance của edit, draft và output lưu lại

- **Ai sửa gì:** workspace host ghi mọi edit thực hiện qua editor adapter (`edit_file`, `edit_lines`, `edit_apply`, `write_file`, rename/delete): đọc trước, áp dụng một lần, đọc lại trong editor, giữ salted digest + author **theo từng dòng**. Author là principal authenticated và managed agent attempt đã được gateway attest; tham số tool không thể tự nhận là author.
- **Evidence:** `verified` (áp dụng, đọc lại, text khớp) hoặc `observed` (không thể xác nhận/partial, không cấp credit dòng). Command/test/process chỉ là observation, không claim file.
- **Storage:** chỉ RAM theo workspace activation, không source text hoặc file disk/coordinator DB/audit/operation metadata/commit/VSIX. Reload/handoff/deactivate → mất, attribution trở thành `unattributed`. Cap **500 records**, 300 files, 20.000 dòng/file và 400.000 dòng tổng; file >1 MiB, binary và credential không track line-by-line.
- **Visibility:** `changes_list` chỉ trả record của caller; ID caller khác như unknown. Người dùng editor thấy tất cả trên Changes page (path/count), không MCP tool nào xem view tổng.
- **Draft:** `git_draft` phân loại uncommitted hunks `own`/`other`/`review`/`unattributed`, chỉ tự chọn own hunk saved/unstaged/non-credential. Draft thuộc caller+attempt+activation, TTL **15 phút**, stale khi HEAD/branch/index/file đổi hoặc file selected có unsaved buffer. `git_commit_plan` nhận `draftId`, sau đó apply vẫn qua approval và alternate-index, draft không cấp quyền commit. Không chọn hunk của caller khác; `review/unattributed` chỉ với `acceptUnverified`. Hunk chỉ xóa dòng, file xóa, rename hoặc mode change không tự chọn vì delete không có author line.
- **Stored output:** `run_command`/`process_start`/`test_run` output >256 KiB được mask (kể cả split token) rồi ghi private extension storage. `artifact_read` chỉ chủ sở hữu đúng activation, foreign/stale/expired/forged ID như nhau. Cap 8 MiB/output, 50 outputs, 64 MiB tổng, TTL 1 giờ; xóa khi activation kết thúc. Nếu không lưu được, result nêu rõ nhưng exit status không đổi.

## Lịch sử tool call (Activity)

Gateway lưu **bền vững, riêng tư** mọi tool call: input **trước** gate, result chính xác đã trả, approval/outcome. Chỉ kết nối window đã xác thực truy cập; **không** có MCP tool/resource/prompt/alias để caller, tunnel, managed agent hay cell `execute` đọc, export, clear hoặc cấu hình, kể cả Full Control.

Mask/filter chạy **trước** enqueue/write: key/pattern secret, JWT/token/private key và hình ảnh được che/bỏ; call tới credential file giữ lại toàn payload; search index **không chứa text payload**. Bộ lọc là heuristic nên UI giải thích giới hạn. Unix quyền 0700/0600; Windows dựa vào ACL thư mục state user (không xác minh riêng). Không chống tamper từ process cùng user. Không upload/sync. Xem [Activity](../guides/activity-and-call-history.md).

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
| Consent giả/stale | Decision token chỉ gateway/window, ID và scope match request, workspace còn active, timeout/mismatch → deny | `oauth_http.rs` |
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
| Lọc mạng riêng | Proxy chỉ áp dụng cho Camoufox; backend Integrated và installed đã deprecated chỉ kiểm khi điều hướng và ở địa chỉ cuối; session khởi động khi `allowPrivateNetwork` bật vẫn không lọc cho tới khi đóng; một phán quyết được dùng lại 5 giây | Giữ `allowPrivateNetwork` tắt; đóng session sau khi tắt |
| Thư mục profile browser | Thư mục profile Camoufox giữ cookie của các tài khoản bạn đã đăng nhập; chỉ được bảo vệ bằng quyền file của hệ điều hành | Không chạy phần mềm local không đáng tin cùng OS account |
| Process cùng user | Process user đã chạy có thể đọc IPC token file thuộc cùng user, dù không takeover window đã connect | Chỉ duyệt command đã hiểu |
| Instruction/skill độc hại | `AGENTS.md` và skill body do workspace cung cấp, được gửi tới client như dữ liệu | Không tin instruction từ repo lạ |
| Extension impersonation | Không còn bridge command; envelope vẫn có pairing proof để hạn chế | Không cần thao tác thêm |
| Listener hardening | Loopback/OAuth listener chưa có connection cap/header timeout; named pipe name đoán được nhưng endpoint file chỉ ghi sau bind | Giữ Local HTTP tắt khi không cần |
| Eval/supply chain | Eval chạy code full quyền; Bun hash dựa trên GitHub digest, không có publisher signature | Chỉ duyệt code rõ nguồn; dùng channel `installed/pinned` hoặc tắt Bun |
| Tool schema host | Workspace host không validate lại tool args theo JSON Schema; gateway làm | Không yêu cầu riêng |
| Symlink TOCTOU | Editor API đọc URI nên link đổi giữa canonical check và read vẫn là race | Tránh process untrusted có quyền thay link trong workspace |

## Dependencies và chuỗi cung ứng

- `cargo deny check` pass với một ngoại lệ **dev-dependency** RUSTSEC-2023-0071 (`rsa` 0.9, Marvin timing side-channel) dùng tạo key tạm cho tests; verifier shipping dùng patched `rsa` 0.10 qua `jsonwebtoken` và chỉ verify public signature.
- `pnpm audit --prod` sạch; `pnpm audit` báo hai advisory mức moderate của `minimatch` trong `@vscode/vsce` (tool packaging, không ship).
- JavaScript shipping bundle từ first-party, không kèm third-party runtime npm package. SBOM `dist-vsix/SBOM.cdx.json` liệt kê Rust crates, version/license.
- Bun là chương trình duy nhất tự tải: `oven-sh/bun` GitHub release, SHA-256 theo GitHub được so byte stream; private storage, không trong VSIX, có setting tắt (`codemcp.assets.autoDownload`, `codemcp.eval.bun.enabled`).
- Browser do người dùng cài, không bundle/download. Cloudflare connector nhúng, không tải/spawn `cloudflared`. VSIX có SHA-256 checksum, **chưa ký mã**.

## Secrets và dữ liệu riêng tư

OpenAI key trong SecretStorage và HTTP auth header khi cần; Cloudflare connector token chỉ SecretStorage và RAM gateway (không argv/env con/settings/log); Local MCP bearer tại state file chỉ user đọc. Không ghi secrets vào settings/log/audit/diagnostics/error; **telemetry mặc định tắt**, khi bật chỉ gửi mã, không nội dung/đường dẫn/tham số/URL/tên, và báo cáo hỗ trợ do chủ sở hữu đọc trước khi gửi. `scripts/verify-vsix.mjs` scan toàn file VSIX (kể cả binary) nhằm phát hiện developer paths, user directories, API/private key/JWT pattern; release build remap path. Copy Diagnostics giữ dòng nhưng bỏ local paths, URL queries và token-like strings.

## Telegram (tùy chọn, chỉ chat riêng)

- Mặc định tắt. Gateway chỉ gọi HTTPS đi ra tới Bot API (long polling); không listener, webhook, Mini App hay tunnel.
- Chỉ nhận tin nhắn thường hoặc nhấn nút từ người thật trong chat riêng của họ. Cập nhật từ group, supergroup, channel, business, inline, tin đã sửa, tin chuyển tiếp, bot gửi và sender-chat bị bỏ trước khi phân tích và không bao giờ được trả lời.
- Ghép đôi dùng một mã bearer (128 bit, năm phút, một lần). Mã hợp lệ chỉ tạo yêu cầu pending; Approve cục bộ trong cửa sổ VS Code đã xác thực, với token một lần gắn với yêu cầu và cửa sổ đó, tạo tài khoản và dùng hết mã trong một giao dịch SQLite. Deny chỉ áp dụng cho mã và người dùng đó. Telegram không cho biết thiết bị, IP hay hệ điều hành; không hiển thị hay suy đoán.
- Token bot chỉ nằm trong SecretStorage và bộ nhớ gateway. Quản trị `telegram.*` chỉ truy cập được từ cửa sổ đã xác thực; không phải tool, resource hay prompt và eval bridge không gọi được.
- Lệnh chỉ đọc metadata (không tham số, đường dẫn, log, nội dung tệp hay chủ đề phê duyệt). Năng lực có tác động mặc định tắt, bị giới hạn theo vai trò, kiểm tra lại lúc thực thi và không bao giờ chạy `host.exec` trực tiếp. Telegram không thể đổi bất kỳ cài đặt nào.
- Chat bot không mã hóa đầu cuối: Telegram là đích bên ngoài. Xem [Telegram](../integrations/telegram.md).

## Thu hồi quyền và xóa

Remove credential command xóa secret; Disable Tunnel đóng kết nối; **Close All Browser Sessions** dừng phiên browser; memory entry có thể xóa riêng và database trong private extension storage do user quản lý ([Storage](../reference/storage.md)).

## Báo cáo lỗ hổng

Báo cáo riêng tư theo [SECURITY.md](../../../SECURITY.md), **không đăng vấn đề bảo mật lên public issue**.
