# Runtimes & Assets

**Ngôn ngữ:** [English](../../guides/runtimes-and-assets.md) · **Tiếng Việt**.

Trang **Control Center → Advanced → Runtimes & Assets** hoặc card trên Overview cho biết tool [`execute`](../reference/eval.md) dùng runtime gì và CodeMCP đã tải gì. Chỉ báo dữ liệu do Asset Manager/Eval manager của workspace host cung cấp, không tự đoán từ cache; host disconnect thì báo unavailable thay vì hiển thị trạng thái cũ. Trang cập nhật khi đang mở.

## Những gì trang hiển thị

| Khu vực | Nội dung |
| --- | --- |
| Summary và **What is unavailable, and why** | Runtime ready/chưa ready, platform unsupported, missing/disabled runtime, untrusted workspace, không active workspace; platform và loại remote (WSL/SSH/container) |
| JavaScript/TypeScript (Bun) | State, release channel, tag/version đang cài, dung lượng, thời gian cài/check, **last known good** để rollback, giai đoạn tải, byte/speed và trạng thái xác minh. Cảnh báo offline, GitHub rate limit (khi nào retry), install failed, unsupported platform |
| Browser (Camoufox) | Chương trình Camoufox mà các browser tool chạy trên đó: trạng thái, release được pin, dung lượng thật sau khi cài, bản dựng cho máy này, bản last known good, tiến độ tải và giải nén đo được. Trước khi cài, nêu dung lượng cần tải. Cảnh báo offline, GitHub rate limit, cài lỗi và nền tảng không có bản dựng |
| Python | Version và nguồn tìm thấy (setting, environment active, project venv hoặc system), **không lộ path**; nêu lý do nếu không có và rằng CodeMCP không cài Python |
| Syntax grammars | Số grammar builtin, downloaded/verified, chưa cài/hỏng, có cho phép tải không |
| Active eval kernels | Mỗi kernel của active workspace có runtime, running/idle và tuổi; không lộ code, session name, path hoặc owner |
| Downloads in progress | Các lượt cài đang chạy, có **Cancel download** |
| Settings | Cấu hình runtime có thể chỉnh ngay tại trang |

**Verification** hiển thị đúng `github-digest`, **không phải chữ ký**. Nghĩa là SHA-256 do GitHub công bố khớp bytes tải về; xác nhận asset đúng bản GitHub cung cấp, không chứng minh Bun team ký cryptographic signature.

## Các nút thao tác

| Nút | Tác dụng | Hỏi trước? |
| --- | --- | --- |
| **Retry** | Thử tải lại sau lỗi hoặc khi chưa có bản cài | Không |
| **Reinstall…** | Tải bản mới, chỉ thay bản active **sau xác minh** | Có |
| **Roll back…** | Dùng lại phiên bản previous/last known good | Có |
| **Clean up…** | Xóa các version không phải active hoặc previous | Có |
| **Cancel download** | Dừng download; bản đã cài giữ nguyên | Không |
| **Stop… / Reset…** (kernel) | Kết thúc kernel/process hoặc reset với biến trống | Có |

Nút không khả dụng vẫn hiện kèm **lý do** (ví dụ **Installed only** không cho download). Trang không tự chạy hành động; mỗi nút gọi extension command và khi cần xác nhận bằng Quick Pick. Workspace host kiểm tra lại request với trạng thái live, từ chối ID giả/stale. Command Palette cũng có **CodeMCP: Retry Runtime Download**, **Reinstall Runtime…**, **Roll Back Runtime…**, **Clean Up Old Runtime Versions…**, **Cancel Runtime Download**.

Download đang chạy là **operation** (loại `Program download`) trên Operations page, dừng được ở đó; không chặn Deactivate vì thuộc CodeMCP chứ không phải workspace. Chỉ ghi `confirmed` sau khi thực sự dừng.

## Settings

| Setting | Mặc định | Tác dụng |
| --- | --- | --- |
| `codemcp.eval.bun.enabled` | `true` | Cho phép JS/TS eval; tắt sẽ dừng Bun kernel và download |
| `codemcp.eval.bun.releaseChannel` | `latest` | `latest` theo release chính thức mới nhất; `pinned` theo version cấu hình; `installed` không tải |
| `codemcp.eval.bun.version` | Trống | Pin `1.2.3`, `v1.2.3` hoặc `bun-v1.2.3` |
| `codemcp.eval.python.enabled` | `true` | Cho phép Python, tắt dừng kernel |
| `codemcp.eval.python.interpreter` | Trống | Full path Python; nếu trống tìm tự động, nếu có thì chỉ dùng path đó |
| `codemcp.assets.autoDownload` | `true` | Tự tải asset sau startup; tắt thì offline mặc định, nhưng **Retry/Reinstall** do user gọi vẫn tải |
| `codemcp.assets.updateCheckIntervalHours` | `24` | Thời gian cache truy vấn latest release trước khi hỏi lại GitHub |
| `codemcp.assets.maxCacheSizeMB` | `600` | Dọn version cũ vượt giới hạn, giữ active và previous |

Setting có hiệu lực tức thì không cần reload. Runtime được probe lại; đổi channel/version sẽ cài nền (trừ khi autoDownload tắt); runtime bị tắt thì kernel dừng. Giá trị sai bị bỏ qua và báo lý do, lựa chọn hợp lệ trước được giữ.

## Trình duyệt Camoufox

Camoufox là một bản tải riêng và lớn (khoảng 0,3–0,7 GB tùy nền tảng, tối đa 1,3 GB trên đĩa sau khi giải nén), lưu trong private storage riêng của extension, không bao giờ nằm trong VSIX hay project. Nó do chính extension host chạy gateway quản lý, tách khỏi Bun manager, với cùng các kiểm tra: release được pin (`v152.0.4-beta.30`), chỉ nhận SHA-256 do GitHub công bố, chỉ giải nén khi mọi entry là file/thư mục thường nằm trong thư mục cài (không link, không thoát đường dẫn, có giới hạn dung lượng và số lượng), chương trình phải báo đúng version của release trước khi dùng, và bản trước được giữ lại để **Roll back…**. Tải bị ngắt sẽ tiếp tục từ chỗ dừng; **Cancel download** xóa phần đã tải. Có bản dựng cho Windows x64, Linux x64/arm64 (glibc) và macOS x64/arm64; hệ khác thì trang báo rõ và không tải gì. Cài nền theo `codemcp.assets.autoDownload`; tắt thì dùng **Retry** để cài khi cần. Khi bản cài sẵn sàng, gateway được báo vị trí chương trình; nếu bị xóa, gateway được báo là không còn.

## Lưu ý

- **Bun là quyết định về chuỗi cung ứng:** tải từ GitHub release chính thức của `oven-sh/bun` vào private storage của **host chạy runtime**, không tải vào project và không đóng trong VSIX. Có thể tắt bằng `codemcp.eval.bun.enabled` hoặc `codemcp.assets.autoDownload`.
- **`execute` chạy mã bất kỳ với quyền của user**, không phải sandbox ([Eval](../reference/eval.md)).
- Python tùy chọn và CodeMCP **không tự cài**.
- Cài package qua `pip`/`bun add` trong cell có thể chạy install script với quyền của bạn.
- Ở WSL/SSH/container, chương trình chạy trên máy remote; Linux Bun được tải tại host đó.
- Offline: version đã cài vẫn dùng được. Version thiếu chỉ có khi có mạng và Retry hoặc bật auto download.