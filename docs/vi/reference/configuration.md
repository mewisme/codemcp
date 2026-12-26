# Tham khảo cấu hình

**Ngôn ngữ:** [English](../../reference/configuration.md) · **Tiếng Việt**.

Cấu hình CodeMCP ngay trong VS Code: **Control Center → Settings** sửa mọi setting `codemcp.*` đang hoạt động ([Editor UI](../guides/editor-ui.md)); command xử lý secrets, và biến môi trường dành cho gateway trong test/CI. Settings được khai báo tại `extensions/codemcp/package.json` và tài liệu này được đối chiếu theo file đó.

**OpenAI API key và Cloudflare Tunnel Token không phải settings**: nhập qua form/command bảo mật và lưu trong VS Code SecretStorage ([Storage](storage.md)).

## Settings

**Machine scope** nghĩa là setting lấy từ user settings trên máy, không lấy từ `.vscode/settings.json` của workspace.

| Setting | Kiểu | Mặc định | Phạm vi | Ý nghĩa |
| --- | --- | --- | --- | --- |
| `codemcp.language` | `auto` \| `en` \| `vi` | `auto` | application | Ngôn ngữ trang và thông báo của extension. `auto` theo ngôn ngữ VS Code; tên command/setting vẫn theo editor và trang đã mở đổi khi mở lại. |
| `codemcp.approvals.notifyWhenUnfocused` | boolean | `true` | machine | Hiện thông báo hệ thống khi một approval hoặc yêu cầu truy cập chờ 3 giây mà cửa sổ này đang ở nền. Thông báo chỉ nói có việc đang chờ |
| `codemcp.approvals.timeoutSeconds` | number | `120` | machine | Số giây chờ approval trước khi tự Deny; áp dụng sau lần khởi động gateway tiếp theo. |
| `codemcp.mcp.mode` | `code` \| `direct` | `code` | machine | Bề mặt công cụ MCP: `code` chỉ có `search`, `execute` và `approval_wait`, `direct` có mọi công cụ gốc. Client phải kết nối lại để làm mới ([Chế độ MCP](mcp-modes.md)) |
| `codemcp.localHttp.enabled` | boolean | `false` | machine | MCP HTTP loopback được bảo vệ bằng bearer; tắt thì không socket, không token, không `mcp-endpoint.json`. |
| `codemcp.openai.enabled` | boolean | `false` | window | Kết nối OpenAI Secure MCP Tunnel. |
| `codemcp.openai.tunnelId` | string | `""` | machine | Tunnel ID của OpenAI, không phải secret. |
| `codemcp.cloudflare.named.enabled` | boolean | `false` | machine | Bật Cloudflare Named Tunnel. |
| `codemcp.cloudflare.named.hostname` | string | `""` | machine | Public hostname của route Named Tunnel. |
| `codemcp.cloudflare.named.authMode` | `access` \| `oauth` | `access` | machine | `access` hoặc `oauth`: ai được gọi qua Named Tunnel. `oauth` công khai OAuth origin và không dùng Access settings. |
| `codemcp.cloudflare.named.teamDomain` | string | `""` | machine | Cloudflare Access team domain: `<team>.cloudflareaccess.com`. |
| `codemcp.cloudflare.named.audience` | string | `""` | machine | AUD tag của ứng dụng Cloudflare Access. |
| `codemcp.cloudflare.named.allowedCallers` | string[] | `[]` | machine | Email hoặc service-token client ID được phép gọi; danh sách trống **chặn tất cả**. |
| `codemcp.cloudflare.named.scopes` | string[] | `["read"]` | machine | Những nhóm tool được công bố qua Named Tunnel. |
| `codemcp.cloudflare.named.allowedOrigins` | string[] | `[]` | machine | Các browser origin được phép truy cập ngoài hostname tunnel. |
| `codemcp.browser.privateMode` | `headless` \| `headed` | `headless` | machine | Chế độ mà phiên Camoufox riêng tư bắt đầu khi công cụ không yêu cầu chế độ nào. Phiên đang mở giữ nguyên chế độ. |
| `codemcp.browser.agentMode` | `headless` \| `headed` | `headless` | machine | Chế độ mà profile trình duyệt của các backend agent (ChatGPT Web, Gemini Web) làm việc. Trình duyệt đang chạy giữ chế độ của nó cho tới khi đóng; đăng nhập luôn là cửa sổ hiển thị. |
| `codemcp.providers.verifyInContext` | boolean | `true` | machine | Cho phép **Check** xác minh composer có hiện trong tab đăng nhập của bạn; không đọc nội dung trang/cookie/token. |
| `codemcp.assets.autoDownload` | boolean | `true` | machine | Tự tải Bun từ release `oven-sh/bun` chính thức vào private storage, xác minh SHA-256 GitHub. Tắt thì không tự tải, bản đã cài vẫn chạy. |
| `codemcp.assets.updateCheckIntervalHours` | integer 1–720 | `24` | machine | Số giờ tin kết quả truy vấn latest release trước khi hỏi lại GitHub (latest channel). |
| `codemcp.eval.bun.enabled` | boolean | `true` | machine | Cho phép JS/TS eval; tắt dừng Bun kernel và Bun download. |
| `codemcp.eval.bun.releaseChannel` | `latest` \| `pinned` \| `installed` | `latest` | machine | `latest` theo bản chính thức mới nhất; `pinned` đúng version cấu hình; `installed` không tải. |
| `codemcp.eval.bun.version` | string | `""` | machine | Version Bun được pin, ví dụ `1.2.3`, `v1.2.3`, `bun-v1.2.3`. |
| `codemcp.eval.python.enabled` | boolean | `true` | machine | Cho phép Python eval; tắt sẽ dừng Python kernel. Máy không có Python dùng được thì CodeMCP tải một bản. |
| `codemcp.eval.python.interpreter` | string | `""` | machine | Full path interpreter Python; trống thì tự tìm, có giá trị thì chỉ dùng candidate đó. |
| `codemcp.ast.downloadGrammars` | boolean | `true` | machine | Cho phép `ast_grammar_install` tải grammar WebAssembly đã pin khi được phê duyệt. |
| `codemcp.problems.hover` | boolean | `true` | machine | Thêm liên kết "Sao chép prompt cho CodeMCP" vào hover của lỗi và cảnh báo. |
| `codemcp.logs.enabled` | boolean | `true` | machine | Giữ execution log đã mask output của command/process/test/eval; bật `codemcp.logs.logInput` mới lưu input. Tắt không ghi log mới, log cũ giữ đến khi clear/hết hạn. Không cấp log cho AI. |
| `codemcp.logs.autoCleanup` | boolean | `true` | machine | Tự dọn log của run đã kết thúc sau retention, kiểm tra mỗi phút; tắt thì chỉ quota count/size và clear thủ công mới xóa. |
| `codemcp.logs.retentionHours` | integer 1–168 | `24` | machine | Giờ giữ log run đã kết thúc; không tự xóa log đang chạy. |
| `codemcp.logs.logInput` | boolean | `false` | machine | Lưu cả command/cell source đã che known secret như `--password`, `--token`, `-p=`, Authorization và credential URL. Masking chỉ best effort. |

### Setting đã deprecated

`codemcp.cloudflare.cloudflaredPath`, `codemcp.cloudflare.cloudflaredSha256`, `codemcp.cloudflare.named.originPort` **không còn tác dụng** vì connector Cloudflare được nhúng, không cần cài process hoặc mở origin port. Token Named đã lưu vẫn hoạt động.

### Permission mode

**Read Only, Ask for Approval, Auto Execute, Trusted Workspace, Full Control** không phải setting `codemcp.*`. Dùng **CodeMCP: Set Permission Mode…** hoặc **Control Center → Permissions**; **Reset Permission Mode to Ask for Approval** để khôi phục mode mặc định ([Operations](../guides/permissions-and-operations.md)).

## Biến môi trường

Gateway đọc khi khởi động. Chủ yếu phục vụ test/CI/diagnostics; extension tự cung cấp giá trị bình thường.

| Biến | Mặc định | Tác dụng |
| --- | --- | --- |
| `CODEMCP_STATE_DIR` | per-user state directory ([storage.md](storage.md)) | Thư mục state cho database điều phối, endpoint và browser profile. Mỗi test gateway cần state dir riêng; gateway thứ hai sở hữu cùng dir trả `Busy`. |
| `CODEMCP_LOCAL_HTTP` | unset (off) | `1` hoặc `true` bật Local MCP endpoint lúc khởi động. |
| `CODEMCP_MCP_PORT` | `0` (random) | Port Local MCP endpoint. |
| `CODEMCP_MCP_MODE` | unset | `code` hoặc `direct` ép chế độ MCP lúc gateway khởi động, ưu tiên hơn lựa chọn đã lưu. Dành cho CI và test. |
| `CODEMCP_APPROVAL_TIMEOUT_MS` | `120000` | Timeout approval của client không dùng được `approval_wait` (giới hạn 50–600000 ms). |
| `CODEMCP_APPROVAL_INLINE_MS` | `20000` | Thời gian một request chờ chủ sở hữu trước khi trả `pending_approval` (cùng giới hạn). |
| `CODEMCP_APPROVAL_TICKET_TTL_MS` | `600000` | Thời gian prompt còn mở với client dùng được `approval_wait`, và với yêu cầu chuyển kết nối (cùng giới hạn). |
| `CODEMCP_TRANSFER_DEADLINE_MS` | `10000` | Thời gian handoff đợi effectful call hoàn thành, cùng clamp. |
| `CODEMCP_HOLDER_GRACE_MS` | `15000` | Grace period khi holder mất kết nối trước khi nhả lease, cùng clamp. |
| `CODEMCP_OPENAI_BASE_URL` | `https://api.openai.com` | Base URL OpenAI API; test dùng local double. |
| `CODEMCP_BROWSER_HEADLESS` | unset | `1` hoặc `true`: máy không có màn hình (test, server); mọi cửa sổ Camoufox mở ở chế độ headless. |

Biến bật test tùy chọn: `CODEMCP_NET_TESTS=1` (grammar downloads), `CODEMCP_BENCH=1` (benchmarks) and `CODEMCP_LIVE_QUICK_TUNNEL=1` (a real
Quick Tunnel, see [cloudflare.md](../connections/cloudflare.md)). See [building and testing](../development/building-and-testing.md#các-lớp-test).

## Thiết lập managed agent

Managed agent ([hướng dẫn](../guides/chat-tasks-and-managed-agents.md)) được owner cấu hình trên trang Control Center **Agent backends** ([hướng dẫn](../guides/agent-backends.md)), không phải trong settings của VS Code. Giá trị nằm trong các file không bí mật ở thư mục state của gateway, mục `managed/`, và được đổi bằng request owner-only của gateway (không bao giờ là MCP tool): `managed.configure`, `managed.check`, `managed.endpoint.*` và `managed.routing.set`. Mọi backend đều tùy chọn và tắt mặc định.

`managed/config.json` (version 2), đổi bằng `managed.configure {patch:{...}}`:

| Khóa | Mặc định | Tác dụng |
| --- | --- | --- |
| `fanoutMode` | `auto` | Mức độ `agent_fanout` đề xuất chia việc: `off`, `auto`, `conservative` hoặc `aggressive` |
| `maxAgents` | `4` | Số agent chạy cùng lúc trên mọi backend (1–4) |
| `routingOrder` | `[]` | Id backend theo thứ tự được thử; backend không có trong danh sách thì không bao giờ được chọn tự động (danh sách trống nghĩa là mọi backend, theo thứ tự đăng ký). Tối đa 16 |
| `routingSpillover` | `false` | Spawn unattended có chỉ định backend được phép chuyển sang các backend đã bật khác của thứ tự. Tắt: chỉ định backend nghĩa là backend đó |
| `claimGuard` | `true` | Khi agent đang chờ claim, lời gọi có tác động của session không gắn với agent nào vẫn hỏi owner ở Auto Execute và Trusted Workspace; Full Control không bao giờ hỏi |
| `pathDeny` | `[]` | Mẫu kiểu gitignore, tính từ gốc workspace, mà không managed agent nào được đọc hay ghi bất kể policy. Tối đa 64 |

`managed/backends/<id>.json`, mỗi backend một file, đổi bằng `managed.configure {backend:"<id>", patch:{...}}` (một patch được kiểm tra toàn bộ rồi áp dụng hoặc từ chối toàn bộ):

| Backend | Khóa |
| --- | --- |
| `chatgpt-web`, `gemini-web` | `enabled` (cần `acknowledgeTerms: true` trong cùng patch; thời điểm lưu thành `termsAcknowledgedMs`), `connectorName` (mặc định `CodeMCP` với `gemini-web`, không có với `chatgpt-web`), `maxAgents` (1–4, mặc định 2), `responseGraceMs`, `noCompletionGraceMs` |
| `model-api` | `enabled` (không cần xác nhận), `scopeCeiling` (danh sách `read`, `write`, `execute`, `network`; mặc định `["read"]`; `control` bị từ chối), `budget` (`maxTurns` 30, `maxToolCalls` 100, `maxTokens` 1 000 000, `maxWallSeconds` 1200 mặc định; giới hạn cứng 500, 2000, 50 000 000 và 21600) |

`managed/endpoints.json` (không bí mật, đổi bằng `managed.endpoint.upsert`, `.remove`, `.setHeader`, `.clearHeader`, `managed.template.upsert`, `.template.remove` và `managed.routing.set`; nghiêm ngặt, khóa lạ bị từ chối). File do bản trước ghi vẫn được đọc nguyên vẹn. File chứa các provider đã lưu (tên, giao thức, địa chỉ, không có key), `endpoints[]` (giao diện gọi là *profile*, tối đa 16; mỗi profile giữ bản sao riêng của provider đã tạo ra nó) mỗi cái có `id` (chữ thường, chữ số và dấu gạch ngang), `label`, `family` (`openai-chat`, `openai-responses` hoặc `anthropic`), `baseUrl` (`https`, hoặc `http` cho host loopback), `headers[]` (chỉ tên, tối đa 8), `accounts[]` (`label`, `maxConcurrent` 1–8; tối đa 8), `models[]` (model nhập tay: `id`, `contextWindow`, `maxOutput`, `capabilities` `{tools, images, thinking, effortLevels}`; tối đa 64), `timeoutMs` (1000–600000, mặc định 60000) và `anthropicVersion` (chỉ Anthropic); và `policy.workloads`, ánh xạ từ `light`, `coding`, `reasoning` hoặc `multimodal` tới các model được thử theo thứ tự (`{endpoint, model, effort?}`, tối đa 8; không có `effort` nghĩa là Auto, danh sách rỗng để gateway chọn). Model và khả năng do provider báo chỉ được cache trong bộ nhớ (24 giờ) và tìm lại sau khi khởi động lại.

**Bí mật không nằm trong các file này.** API key và giá trị header bí mật nằm trong secret storage của editor và chỉ gửi vào bộ nhớ gateway (`managed.endpoint.setCredential`, `.clearCredential`, `.setHeader`); gateway restart thì quên và editor gửi lại. File layout một-backend của các bản trước được migrate một lần, chỉ tiến, sang `backends/chatgpt-web.json`; bản gốc giữ thành `config.json.v1`, và patch `managed.configure` phẳng kiểu cũ vẫn đi vào backend đầu tiên.

## Lệnh

Trong Command Palette, lệnh có tiền tố `CodeMCP:`. Các identifier được khai báo trong
`extensions/codemcp/package.json`.

| Nhóm | Command identifiers |
| --- | --- |
| Trạng thái và workspace | `codemcp.showStatus`, `codemcp.controlCenter.open`, `codemcp.pickWorkspace`, `codemcp.activateHere`, `codemcp.deactivate`, `codemcp.reconcile`, `codemcp.restartGateway`, `codemcp.views.refresh`, `codemcp.diagnostics.copy`, `codemcp.settings.open` |
| Operations và phân quyền | `codemcp.operations.show`, `codemcp.operations.stop`, `codemcp.operations.stopEligibleAndDeactivate`, `codemcp.terminals.open`, `codemcp.terminals.cleanup`, `codemcp.logs.open`, `codemcp.logs.clear`, `.clearWorkspace`, `.clearAll`, `codemcp.permissions.setMode`, `codemcp.permissions.reset` |
| Runtimes | `codemcp.runtimes.retry`, `.reinstall`, `.cleanup`, `.cancelInstall`, `.stopKernel`, `.resetKernel` (the last two are reached from the Runtimes & Assets page only) |
| Local MCP | `codemcp.localHttp.enable`, `codemcp.localHttp.disable`, `codemcp.mcp.copyConnection` |
| OpenAI Tunnel | `codemcp.openai.setCredential`, `.removeCredential`, `.enable`, `.disable`, `.test`, `.reconnect` |
| Cloudflare | `codemcp.cloudflare.setNamedToken`, `.removeNamedToken`, `.startQuick`, `.stopQuick`, `.named.enable`, `.named.disable`, `.named.reconnect` |
| OAuth | `codemcp.oauth.enable`, `.disable`, `.setPublicUrl`, `.switchIngress`, `.setMode`, `.test`, `.copyUrl`, `.reviewPending`, `.showClients`, `.revoke`, `.revokeAll` |
| Browser và accounts | `codemcp.browser.test`, `.closeAll`, `.setPrivateMode`, `.profile.create` / `.delete` / `.setMode` / `.grant` / `.revoke`, `.session.close` / `.closeTab` / `.restart`, `.viewer.open`; `codemcp.account.login`, `.done`, `.verify`, `.disconnect`, `.forget` |
| Chat tasks | `codemcp.agents.monitor`, `codemcp.agent.openChat`, `.copyPrompt`, `.pasteReply`, `.viewResult`, `.cancel`, `.revive` |
| Managed agents | `codemcp.managed.showAgents`, `.cancel`, `.delete`, `.copyResult` (bật backend và đặt connector name, browser, profile, giới hạn là các action trên thẻ backend ở trang Agent backends) |
| Agent backends | `codemcp.backends.enable`, `.disable`, `.check`, `.moveUp`, `.moveDown`, `.setScopeCeiling`, `.setBudget`, `.setMaxAgents`, `.setFanout`, `.toggleSpillover`, `.toggleClaimGuard`, `.addPathDeny`, `.removePathDeny`; `codemcp.backends.endpoint.add`, `.edit`, `.test`, `.discover`, `.addModel`, `.addAccount`, `.remove`; `codemcp.backends.account.setKey`, `.removeKey`, `.remove`; `codemcp.backends.routing.setEffort` |
| Work plan | `codemcp.plans.show`, `.edit`, `.review`, `.resolveConflict`, `.lockDecision`, `.comment`, `.resolveComment`, `.reject`, `.archive`, `.restore`, `.delete`, `.copyImplementPrompt` (chỉ duyệt plan được trên trang review) |
| Dữ liệu | `codemcp.memory.manage`, `codemcp.skills.list`, `codemcp.context.debug`, `codemcp.showAuditLog` |

Các test hook ẩn `_codemcp.*` chỉ tồn tại khi extension không chạy Production mode.