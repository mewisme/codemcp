# Tham khảo cấu hình

**Ngôn ngữ:** [English](../../reference/configuration.md) · **Tiếng Việt**.

Cấu hình CodeMCP ngay trong VS Code: **Control Center → Settings** sửa mọi setting `codemcp.*` đang hoạt động ([Editor UI](../guides/editor-ui.md)); command xử lý secrets, và biến môi trường dành cho gateway trong test/CI. Settings được khai báo tại `extensions/codemcp/package.json` và tài liệu này được đối chiếu theo file đó.

**OpenAI API key và Cloudflare Tunnel Token không phải settings**: nhập qua form/command bảo mật và lưu trong VS Code SecretStorage ([Storage](storage.md)).

## Settings

**Machine scope** nghĩa là setting lấy từ user settings trên máy, không lấy từ `.vscode/settings.json` của workspace.

VS Code Stable, Insiders và mỗi profile VS Code có settings riêng nhưng dùng chung một gateway. Khi kết nối, một cửa sổ chỉ gửi những gì bạn đã đặt trong editor đó, không bao giờ gửi giá trị mặc định: nó không tắt kết nối, chương trình trình duyệt hay telemetry mà editor khác đã thiết lập. Nếu hai editor đang mở đặt cùng một mục khác nhau, giá trị đặt trước vẫn có hiệu lực cho đến khi bạn đổi nó trong editor kia. Việc tắt telemetry hoặc `codemcp.browser.allowPrivateNetwork` luôn được áp dụng; mỗi quyền này cũng kết thúc khi cửa sổ cuối cùng của những editor đã cho phép nó đóng lại mà editor khác vẫn còn kết nối.

Setting bật/tắt có giá trị không phải `true` hay `false` (chữ trong dấu nháy, `null`, số) được coi là tắt, và trang Settings nói rõ điều đó. Ngoại lệ: `codemcp.eval.bun.enabled`, `codemcp.eval.python.enabled`, việc tải Bun và Python của `codemcp.assets.autoDownload`, và các setting bật/tắt trong `codemcp.terminal.cleanup` dùng giá trị mặc định, tức là bật.

| Setting | Kiểu | Mặc định | Phạm vi | Ý nghĩa |
| --- | --- | --- | --- | --- |
| `codemcp.language` | `auto` \| `en` \| `vi` | `auto` | application | Ngôn ngữ trang và thông báo của extension. `auto` theo ngôn ngữ VS Code; tên command/setting vẫn theo editor và trang đã mở đổi khi mở lại. |
| `codemcp.approvals.notifyWhenUnfocused` | boolean | `true` | machine | Hiện thông báo hệ thống khi một approval hoặc yêu cầu truy cập chờ 3 giây mà cửa sổ này đang ở nền. Thông báo chỉ nói có việc đang chờ |
| `codemcp.timeouts.waitSeconds` | integer | `120` | application | Số giây CodeMCP chờ (10 đến 600): chờ phê duyệt của client không dùng được `wait` hoặc của lệnh gọi do subagent thực hiện (hết giờ là từ chối), và chờ lời gọi đang chạy khi chuyển workspace (hết giờ thì workspace bị chặn, lời gọi vẫn chạy). Áp dụng khi gateway khởi động lần tới, theo giá trị của cửa sổ khởi động nó. Thay cho `codemcp.approvals.timeoutSeconds`; giá trị đã đặt ở đó được chuyển sang. |
| `codemcp.mcp.mode` | `code` \| `direct` | `code` | machine | Bề mặt công cụ MCP: `code` chỉ có `search` và `execute`, `direct` có mọi công cụ gốc. Client phải kết nối lại để làm mới ([Chế độ MCP](mcp-modes.md)) |
| `codemcp.localHttp.enabled` | boolean | `false` | machine | MCP HTTP loopback được bảo vệ bằng bearer; tắt thì không socket, không token, không `mcp-endpoint.json`. |
| `codemcp.openai.enabled` | boolean | `false` | machine | Kết nối OpenAI Secure MCP Tunnel. |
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
| `codemcp.browser.allowPrivateNetwork` | boolean | `false` | machine | Cho trình duyệt truy cập địa chỉ private, loopback và link-local. Khi bật sẽ hỏi trước; phiên đang mở giữ quy tắc lúc nó bắt đầu ([trình duyệt](../guides/browser.md)). |
| `codemcp.capabilities.enabled` | boolean | `true` | machine | Dùng server MCP upstream và các file định nghĩa trong `.agents`, `.cm` và `~/.cm`. Tắt thì đóng mọi kết nối upstream và chỉ còn công cụ có sẵn; kỹ năng trong `.cm` không được đọc; file, mức tin cậy và thông tin xác thực đã lưu vẫn được giữ ([capabilities](../guides/capabilities.md)). |
| `codemcp.telemetry.enabled` | boolean | `false` | machine | Gửi số liệu sử dụng và lỗi ẩn danh (chỉ gồm mã). Công tắc telemetry của chính VS Code cũng phải cho phép ([telemetry](../guides/telemetry-and-support-reports.md)). |
| `codemcp.assets.autoDownload` | boolean | `true` | machine | Tự tải và cập nhật các chương trình CodeMCP cần vào private storage, chạy nền sau khi khởi động: Bun (từ `oven-sh/bun`), trình duyệt Camoufox (từ `mewisme/camoucat-mirror`) và, khi máy không có Python dùng được, Python (từ `astral-sh/python-build-standalone`). Mỗi archive được so với SHA-256 do GitHub công bố ([bảo mật](../concepts/security.md#eval-và-runtime-tải-về)). Tắt thì không tự tải hay tự cập nhật; bản đã cài vẫn chạy, **Retry** và **Reinstall** vẫn tải. |
| `codemcp.assets.updateCheckIntervalHours` | integer 1–720 | `24` | machine | Số giờ tin kết quả truy vấn latest release trước khi hỏi lại GitHub (latest channel). |
| `codemcp.eval.bun.enabled` | boolean | `true` | machine | Cho phép JS/TS eval; tắt dừng Bun kernel và Bun download. |
| `codemcp.eval.bun.releaseChannel` | `latest` \| `pinned` \| `installed` | `latest` | machine | `latest` theo bản chính thức mới nhất; `pinned` đúng version cấu hình; `installed` không tải. |
| `codemcp.eval.bun.version` | string | `""` | machine | Version Bun được pin, ví dụ `1.2.3`, `v1.2.3`, `bun-v1.2.3`. |
| `codemcp.eval.python.enabled` | boolean | `true` | machine | Cho phép Python eval; tắt sẽ dừng Python kernel và việc tải Python. Máy không có Python dùng được thì CodeMCP tải một bản. |
| `codemcp.eval.python.interpreter` | string | `""` | machine | Full path interpreter Python; trống thì tự tìm, có giá trị thì chỉ dùng candidate đó. |
| `codemcp.ast.downloadGrammars` | boolean | `true` | machine | Cho phép `ast_grammar_install` tải grammar WebAssembly đã pin khi được phê duyệt. |
| `codemcp.problems.hover` | boolean | `true` | machine | Thêm liên kết "Sao chép prompt cho CodeMCP" vào hover của lỗi và cảnh báo. |
| `codemcp.terminal.reveal` | `never` \| `onError` \| `first` \| `always` | `onError` | machine | Khi nào terminal của một lệnh được hiển thị. Việc hiển thị không bao giờ chiếm tiêu điểm bàn phím. |
| `codemcp.terminal.cleanup.enabled` | boolean | `true` | machine | Tự động đóng terminal của các lệnh đã kết thúc theo số lượng và tuổi. Không bao giờ đóng terminal của lệnh đang chạy, terminal bạn đang xem hoặc terminal chưa xác minh được là đã kết thúc. |
| `codemcp.terminal.cleanup.maxCompleted` | integer 1–100 | `5` | machine | Số terminal của lệnh đã kết thúc được giữ mở; terminal cũ nhất bị đóng trước. |
| `codemcp.terminal.cleanup.successTtlMinutes` | integer 1–1440 | `10` | machine | Số phút giữ mở terminal của lệnh thành công sau khi kết thúc. |
| `codemcp.terminal.cleanup.failureTtlMinutes` | integer 1–10080 | `30` | machine | Số phút giữ mở terminal của lệnh thất bại hoặc hết thời gian sau khi kết thúc. |
| `codemcp.terminal.cleanup.onDeactivate` | boolean | `true` | machine | Đóng terminal của các lệnh đã kết thúc khi CodeMCP ngừng kích hoạt. Lệnh đang chạy không bị ảnh hưởng. |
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
| `CODEMCP_APPROVAL_TIMEOUT_MS` | `120000` | Timeout approval của client không dùng được `wait`; extension đặt theo `codemcp.timeouts.waitSeconds` (giới hạn 50–600000 ms). |
| `CODEMCP_APPROVAL_INLINE_MS` | `20000` | Thời gian một request chờ chủ sở hữu trước khi trả `pending_approval` (cùng giới hạn). |
| `CODEMCP_APPROVAL_TICKET_TTL_MS` | `600000` | Thời gian prompt còn mở với client dùng được `wait`, và với yêu cầu chuyển kết nối (cùng giới hạn). |
| `CODEMCP_TRANSFER_DEADLINE_MS` | `120000` | Thời gian handoff đợi effectful call hoàn thành; extension đặt theo `codemcp.timeouts.waitSeconds`, cùng clamp. |
| `CODEMCP_HOLDER_GRACE_MS` | `15000` | Grace period khi holder mất kết nối trước khi nhả lease, cùng clamp. |
| `CODEMCP_OPENAI_BASE_URL` | `https://api.openai.com` | Base URL OpenAI API; test dùng local double. |
| `CODEMCP_BROWSER_HEADLESS` | unset | `1` hoặc `true`: máy không có màn hình (test, server); mọi cửa sổ Camoufox mở ở chế độ headless. |

Biến bật test tùy chọn: `CODEMCP_NET_TESTS=1` (tải grammar), `CODEMCP_BENCH=1` (benchmark) và `CODEMCP_LIVE_QUICK_TUNNEL=1` (một Quick Tunnel
thật, xem [Cloudflare](../connections/cloudflare.md)). Xem [build và kiểm thử](../development/building-and-testing.md#các-lớp-test).

## Cài đặt subagent

[Subagent](../guides/subagent.md) được chủ sở hữu cấu hình trên trang **Subagent** của Control Center, không phải trong settings của VS Code. Giá trị nằm trong hai file không bí mật ở thư mục state của gateway và được đổi bằng request owner-only của gateway, không bao giờ bằng MCP tool: `subagent.configure`, `model.endpoint.*`, `model.template.*` và `model.routing.set`.

`subagent/config.json`:

| Khóa | Mặc định | Tác dụng |
| --- | --- | --- |
| `enabled` | `false` | Có được khởi động subagent hay không |
| `scopeCeiling` | `["read"]` | Nhiều nhất một lượt chạy được cấp: danh sách `read`, `write`, `execute`, `network`; `control` bị từ chối |
| `budget` | `maxTurns` 30, `maxToolCalls` 100, `maxTokens` 1.000.000, `maxWallSeconds` 1200 | Những gì một lượt chạy được dùng khi client không nêu budget. Giới hạn cứng: 500, 2000, 50.000.000 và 21600 |
| `maxRunning` | `4` | Số lượt chạy cùng lúc (1 đến 4). Tối đa 16 lượt chạy nữa xếp hàng, và một client có tối đa 8 lượt chạy chưa kết thúc |
| `pathDeny` | `[]` | Mẫu kiểu gitignore, tính từ gốc workspace, mà không lượt chạy nào được đọc hay ghi dù nó xin gì |

`model-api/endpoints.json` (nghiêm ngặt, khóa lạ bị từ chối) chứa các provider đã lưu (tên, giao thức, địa chỉ, không có key), `endpoints[]` (giao diện gọi là *profile*, tối đa 16; mỗi profile giữ bản sao riêng của provider đã tạo ra nó) mỗi cái có `id` (chữ thường, chữ số và dấu gạch ngang), `label`, `family` (`openai-chat`, `openai-responses` hoặc `anthropic`), `baseUrl` (`https`, hoặc `http` cho host loopback), `headers[]` (chỉ tên, tối đa 8), `accounts[]` (`label`, `maxConcurrent` 1–8; tối đa 8), `models[]` (model nhập tay: `id`, `contextWindow`, `maxOutput`, `capabilities` `{tools, images, thinking, effortLevels}`; tối đa 64), `timeoutMs` (1000–600000, mặc định 60000) và `anthropicVersion` (chỉ Anthropic); và `policy.workloads`, ánh xạ từ `light`, `coding`, `reasoning` hoặc `multimodal` tới các model được thử theo thứ tự (`{endpoint, model, effort?}`, tối đa 8; không có `effort` nghĩa là Auto, danh sách rỗng để gateway chọn). Model và khả năng do provider báo chỉ được cache trong bộ nhớ (24 giờ) và tìm lại sau khi khởi động lại.

**Bí mật không nằm trong các file này.** API key và giá trị header bí mật nằm trong secret storage của editor và chỉ gửi vào bộ nhớ gateway (`model.endpoint.setCredential`, `.clearCredential`, `.setHeader`); gateway khởi động lại thì quên và editor gửi lại.

Cài đặt của các bản trước được tiếp nhận ở lần khởi động đầu tiên; file bị hỏng hoặc mới hơn không bao giờ bị thay bằng giá trị mặc định. Xem [Lưu trữ](storage.md#model-endpoint-của-các-bản-trước).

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
| Browser | `codemcp.browser.test`, `.closeAll`, `.profile.create` / `.delete` / `.setMode` / `.grant` / `.revoke`, `.session.close` / `.closeTab` / `.restart`, `.viewer.open` |
| Subagent | `codemcp.subagent.show`, `.cancel`, `.enable`, `.disable`, `.setScopeCeiling`, `.setBudget`, `.setMaxRunning`, `.addPathDeny`, `.removePathDeny` |
| Model endpoint | `codemcp.models.endpoint.add`, `.addFrom`, `.edit`, `.test`, `.discover`, `.addModel`, `.addAccount`, `.headers`, `.remove`; `codemcp.models.account.setKey`, `.removeKey`, `.setLimit`, `.remove`; `codemcp.models.model.edit`, `.remove`; `codemcp.models.template.add`, `.edit`, `.remove`; `codemcp.models.routing.setWorkload`, `.setEffort`; `codemcp.models.cleanup.retry` (`endpoint.addFrom`, `template.edit` và `template.remove` chỉ dùng được từ trang Subagent) |
| Work plan | `codemcp.plans.show`, `.edit`, `.review`, `.resolveConflict`, `.lockDecision`, `.comment`, `.resolveComment`, `.reject`, `.archive`, `.restore`, `.delete`, `.copyImplementPrompt` (chỉ duyệt plan được trên trang review) |
| Dữ liệu | `codemcp.memory.manage`, `codemcp.skills.list`, `codemcp.context.debug`, `codemcp.showAuditLog` |

Các test hook ẩn `_codemcp.*` chỉ tồn tại khi extension không chạy Production mode.