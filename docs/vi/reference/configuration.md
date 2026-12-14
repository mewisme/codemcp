# Tham khảo cấu hình

**Ngôn ngữ:** [English](../../reference/configuration.md) · **Tiếng Việt**.

Cấu hình CodeMCP ngay trong VS Code: **Control Center → Settings** sửa mọi setting `codemcp.*` đang hoạt động ([Editor UI](../guides/editor-ui.md)); command xử lý secrets, và biến môi trường dành cho gateway trong test/CI. Settings được khai báo tại `extensions/codemcp/package.json` và tài liệu này được đối chiếu theo file đó.

**OpenAI API key và Cloudflare Tunnel Token không phải settings**: nhập qua form/command bảo mật và lưu trong VS Code SecretStorage ([Storage](storage.md)).

## Settings

**Machine scope** nghĩa là setting lấy từ user settings trên máy, không lấy từ `.vscode/settings.json` của workspace.

| Setting | Kiểu | Mặc định | Phạm vi | Ý nghĩa |
| --- | --- | --- | --- | --- |
| `codemcp.language` | `auto` \| `en` \| `vi` | `auto` | application | Ngôn ngữ trang và thông báo của extension. `auto` theo ngôn ngữ VS Code; tên command/setting vẫn theo editor và trang đã mở đổi khi mở lại. |
| `codemcp.approvals.timeoutSeconds` | number | `120` | machine | Số giây chờ approval trước khi tự Deny; áp dụng sau lần khởi động gateway tiếp theo. |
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
| `codemcp.browser.backend` | `integrated` \| `external` | `integrated` | machine | `integrated` (mặc định) hoặc `external`; không tự fallback giữa hai backend. |
| `codemcp.browser.external.enabled` | boolean | `false` | machine | Cho phép CodeMCP khởi động installed browser mà bạn đã chọn. |
| `codemcp.browser.external.executablePath` | string | `""` | machine | Đường dẫn chương trình browser; dùng **Choose Installed Browser…** để chọn bản vượt qua DevTools probe. |
| `codemcp.browser.headless` | boolean | `false` | machine | Chạy installed browser ẩn cửa sổ; đăng nhập tương tác cần hiển thị. |
| `codemcp.providers.verifyInContext` | boolean | `true` | machine | Cho phép **Check** xác minh composer có hiện trong tab đăng nhập của bạn; không đọc nội dung trang/cookie/token. |
| `codemcp.assets.autoDownload` | boolean | `true` | machine | Tự tải Bun từ release `oven-sh/bun` chính thức vào private storage, xác minh SHA-256 GitHub. Tắt thì không tự tải, bản đã cài vẫn chạy. |
| `codemcp.assets.updateCheckIntervalHours` | integer 1–720 | `24` | machine | Số giờ tin kết quả truy vấn latest release trước khi hỏi lại GitHub (latest channel). |
| `codemcp.assets.maxCacheSizeMB` | integer 100–20480 | `600` | machine | Dung lượng cache runtime tải về; xóa phiên bản cũ vượt mức nhưng giữ bản active và previous. |
| `codemcp.eval.bun.enabled` | boolean | `true` | machine | Cho phép JS/TS eval; tắt dừng Bun kernel và Bun download. |
| `codemcp.eval.bun.releaseChannel` | `latest` \| `pinned` \| `installed` | `latest` | machine | `latest` theo bản chính thức mới nhất; `pinned` đúng version cấu hình; `installed` không tải. |
| `codemcp.eval.bun.version` | string | `""` | machine | Version Bun được pin, ví dụ `1.2.3`, `v1.2.3`, `bun-v1.2.3`. |
| `codemcp.eval.python.enabled` | boolean | `true` | machine | Cho phép Python eval; tắt sẽ dừng Python kernel. CodeMCP không cài Python. |
| `codemcp.eval.python.interpreter` | string | `""` | machine | Full path interpreter Python; trống thì tự tìm, có giá trị thì chỉ dùng candidate đó. |
| `codemcp.ast.downloadGrammars` | boolean | `true` | machine | Cho phép `ast_grammar_install` tải grammar WebAssembly đã pin khi được phê duyệt. |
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
| `CODEMCP_APPROVAL_TIMEOUT_MS` | `120000` | Timeout approval (giới hạn 50–600000 ms). |
| `CODEMCP_TRANSFER_DEADLINE_MS` | `10000` | Thời gian handoff đợi effectful call hoàn thành, cùng clamp. |
| `CODEMCP_HOLDER_GRACE_MS` | `15000` | Grace period khi holder mất kết nối trước khi nhả lease, cùng clamp. |
| `CODEMCP_OPENAI_BASE_URL` | `https://api.openai.com` | Base URL OpenAI API; test dùng local double. |
| `CODEMCP_BROWSER_PATH` | unset | Test/CI opt-in tương đương chọn installed browser này. |
| `CODEMCP_BROWSER_HEADLESS` | unset | `1` hoặc `true` chạy installed browser headless. |

Biến bật test tùy chọn: `CODEMCP_NET_TESTS=1` (grammar downloads), `CODEMCP_BENCH=1` (benchmarks) and `CODEMCP_LIVE_QUICK_TUNNEL=1` (a real
Quick Tunnel, see [cloudflare.md](../connections/cloudflare.md)). See [building and testing](../development/building-and-testing.md#các-lớp-test).

## Lệnh

Trong Command Palette, lệnh có tiền tố `CodeMCP:`. Các identifier được khai báo trong
`extensions/codemcp/package.json`.

| Nhóm | Command identifiers |
| --- | --- |
| Trạng thái và workspace | `codemcp.showStatus`, `codemcp.controlCenter.open`, `codemcp.pickWorkspace`, `codemcp.activateHere`, `codemcp.deactivate`, `codemcp.reconcile`, `codemcp.restartGateway`, `codemcp.views.refresh`, `codemcp.diagnostics.copy`, `codemcp.settings.open` |
| Operations và phân quyền | `codemcp.operations.show`, `codemcp.operations.stop`, `codemcp.operations.stopEligibleAndDeactivate`, `codemcp.terminals.open`, `codemcp.terminals.cleanup`, `codemcp.logs.open`, `codemcp.logs.clear`, `.clearWorkspace`, `.clearAll`, `codemcp.permissions.setMode`, `codemcp.permissions.reset` |
| Runtimes | `codemcp.runtimes.retry`, `.reinstall`, `.rollback`, `.cleanup`, `.cancelInstall`, `.stopKernel`, `.resetKernel` (the last two are reached from the Runtimes & Assets page only) |
| Local MCP | `codemcp.localHttp.enable`, `codemcp.localHttp.disable`, `codemcp.mcp.copyConnection` |
| OpenAI Tunnel | `codemcp.openai.setCredential`, `.removeCredential`, `.enable`, `.disable`, `.test`, `.reconnect` |
| Cloudflare | `codemcp.cloudflare.setNamedToken`, `.removeNamedToken`, `.startQuick`, `.stopQuick`, `.named.enable`, `.named.disable`, `.named.reconnect` |
| OAuth | `codemcp.oauth.enable`, `.disable`, `.setPublicUrl`, `.switchIngress`, `.setMode`, `.test`, `.copyUrl`, `.reviewPending`, `.showClients`, `.revoke`, `.revokeAll` |
| Browser và providers | `codemcp.browser.chooseBackend`, `.chooseInstalled`, `.rescan`, `.test`, `.disableInstalled`, `.closeAll`; `codemcp.provider.login`, `.done`, `.verify`, `.disconnect`, `.forget` |
| Chat tasks | `codemcp.agents.monitor`, `codemcp.agent.openChat`, `.copyPrompt`, `.pasteReply`, `.viewResult`, `.cancel`, `.revive` |
| Managed agents | `codemcp.managed.enable`, `.disable`, `.check`, `.showAgents`, `.cancel`, `.configureConnector`, `.chooseBrowser`, `.setProfile`, `.setMaxAgents`, `.copyResult` |
| Dữ liệu | `codemcp.memory.manage`, `codemcp.skills.list`, `codemcp.context.debug`, `codemcp.showAuditLog` |

Các test hook ẩn `_codemcp.*` chỉ tồn tại khi extension không chạy Production mode.