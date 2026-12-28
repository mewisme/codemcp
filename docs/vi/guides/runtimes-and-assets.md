# Runtimes & Assets

**Ngôn ngữ:** [English](../../guides/runtimes-and-assets.md) · **Tiếng Việt**.

Trang **Control Center → System → Runtimes & assets** hoặc dòng *Runtimes* trên Overview cho biết tool [`execute`](../reference/eval.md) dùng runtime gì và CodeMCP đã tải gì. Chỉ báo dữ liệu do Asset Manager/Eval manager của workspace host cung cấp, không tự đoán từ cache; host disconnect thì báo unavailable thay vì hiển thị trạng thái cũ. Trang cập nhật khi đang mở.

## Những gì trang hiển thị

| Khu vực | Nội dung |
| --- | --- |
| Summary và **What is unavailable, and why** | Runtime ready/chưa ready, platform unsupported, missing/disabled runtime, untrusted workspace, không active workspace; platform và loại remote (WSL/SSH/container) |
| JavaScript/TypeScript (Bun) | State, release channel, tag/version đang cài, dung lượng, thời gian cài/check, giai đoạn tải, byte/speed và trạng thái xác minh. Cảnh báo offline, GitHub rate limit (khi nào retry), install failed, unsupported platform |
| Browser (Camoufox) | Chương trình Camoufox mà các browser tool chạy trên đó: trạng thái, release đang cài, dung lượng thật sau khi cài, bản dựng cho máy này, tiến độ tải và giải nén đo được. Trước khi cài, nêu dung lượng cần tải. Cảnh báo offline, GitHub rate limit, cài hoặc cập nhật lỗi và nền tảng không có bản dựng |
| Python | Version và nguồn tìm thấy (setting, environment active, project venv, system hoặc bản CodeMCP tải về), **không lộ path**; nêu lý do nếu không có. Bản Python do CodeMCP tải có khu vực riêng với thông tin và nút như Bun |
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
| **Clean up…** | Xóa các version đã bị thay thế mà không còn gì đang dùng | Có |
| **Cancel download** | Dừng download; bản đã cài giữ nguyên | Không |
| **Stop… / Reset…** (kernel) | Kết thúc kernel/process hoặc reset với biến trống | Có |

Nút không khả dụng vẫn hiện kèm **lý do** (ví dụ **Installed only** không cho download). Trang không tự chạy hành động; mỗi nút gọi extension command và khi cần xác nhận bằng Quick Pick. Workspace host kiểm tra lại request với trạng thái live, từ chối ID giả/stale. Command Palette cũng có **CodeMCP: Retry Runtime Download**, **Reinstall Runtime…**, **Clean Up Old Runtime Versions…**, **Cancel Runtime Download**.

Download đang chạy là **operation** (loại `Program download`) trên Operations page, dừng được ở đó; không chặn Deactivate vì thuộc CodeMCP chứ không phải workspace. Chỉ ghi `confirmed` sau khi thực sự dừng.

## Cập nhật và phiên bản cũ

Chương trình đã cài trên kênh mới nhất (Camoufox, Bun ở `latest`, Python tải về) được tự cập nhật, cả khi khởi động lẫn khi cửa sổ mở lâu: hết khoảng kiểm tra cập nhật thì bản mới được tải, xác minh, chạy thử rồi thành bản đang dùng. Không cập nhật khi `codemcp.assets.autoDownload` tắt hoặc runtime đó bị tắt; Bun đã pin vẫn giữ pin. Chỉ giữ bản đang dùng: bản cũ bị xóa khi không còn kernel nào dùng và (trên Windows) không còn đang chạy; trên macOS/Linux, Camoufox cũ được giữ 24 giờ sau khi cài bản mới. Phần còn sót của lần cài bị gián đoạn cũng bị xóa. Không còn roll back, và cập nhật không bao giờ thay một bản bằng bản cũ hơn.

Cập nhật không làm cell phải chờ: kernel khởi động bằng bản đã cài trong khi bản mới đang tải, dù tải ở cửa sổ này hay cửa sổ khác. Khi GitHub không cho biết được release nào (mất mạng, rate limit, trang của proxy hay trang đăng nhập, release bị rút lại), bản đã cài vẫn chạy, trang nêu lý do và CodeMCP sẽ hỏi lại sau. Cập nhật bị lỗi hoặc bị hủy thì bản đã cài vẫn ở trạng thái sẵn sàng; trang nêu lý do và **Retry** thử lại. Chỉ xem trang này thì không tải gì.

Trước khi tải, CodeMCP kiểm tra đĩa có đủ chỗ cho gói nén và chương trình sau khi giải nén không. Nếu không đủ, hoặc hệ thống từ chối ghi file, thông báo sẽ nói rõ điều đó.

Bản tải bị ngắt (mất kết nối, máy ngủ, đóng cửa sổ) được giữ lại và lần sau tải tiếp từ chỗ đó; phần không ai tải tiếp bị xóa sau 7 ngày, còn **Cancel download** xóa ngay. **Reinstall** kiểm tra trước xem chương trình có đang chạy không: nếu có kernel đang dùng, hoặc trên Windows còn cửa sổ Camoufox đang mở, nó dừng trước khi tải và cho biết cần đóng gì.

## Python

Khi workspace chưa được tin cậy, CodeMCP không chạy Python nào nằm trong thư mục của workspace, kể cả interpreter đã cấu hình; CodeMCP tìm lại khi bạn cấp trust.

CodeMCP ưu tiên Python của máy: interpreter đã cấu hình, environment đang active, `.venv` của project, rồi Python hệ thống. Chỉ khi không có CPython 3.9 đến 3.14 nào dùng được và không cấu hình interpreter, CodeMCP mới tải bản hỗ trợ mới nhất từ GitHub release của [`astral-sh/python-build-standalone`](https://github.com/astral-sh/python-build-standalone) vào private storage, chạy nền sau khi khởi động hoặc khi cell đầu tiên cần. `%pip install` trong kernel đó cài vào thư mục package riêng của kernel, không vào Python tải về.

## Settings

| Setting | Mặc định | Tác dụng |
| --- | --- | --- |
| `codemcp.eval.bun.enabled` | `true` | Cho phép JS/TS eval; tắt sẽ dừng Bun kernel và download |
| `codemcp.eval.bun.releaseChannel` | `latest` | `latest` theo release chính thức mới nhất; `pinned` theo version cấu hình; `installed` không tải |
| `codemcp.eval.bun.version` | Trống | Pin `1.2.3`, `v1.2.3` hoặc `bun-v1.2.3` |
| `codemcp.eval.python.enabled` | `true` | Cho phép Python, tắt dừng kernel và việc tải Python |
| `codemcp.eval.python.interpreter` | Trống | Full path Python; nếu trống tìm tự động, nếu có thì chỉ dùng path đó |
| `codemcp.assets.autoDownload` | `true` | Tự tải asset sau startup; tắt thì offline mặc định, nhưng **Retry/Reinstall** do user gọi vẫn tải |
| `codemcp.assets.updateCheckIntervalHours` | `24` | Thời gian cache truy vấn latest release trước khi hỏi lại GitHub |

Setting có hiệu lực tức thì không cần reload. Runtime được probe lại; đổi channel/version sẽ cài nền (trừ khi autoDownload tắt); runtime bị tắt thì kernel dừng. Giá trị sai bị bỏ qua và báo lý do, lựa chọn hợp lệ trước được giữ.

## Trình duyệt Camoufox

Camoufox là một bản tải riêng và lớn (khoảng 1,3 GB, 2,6 GB trên đĩa sau khi giải nén), lưu trong private storage riêng của extension, không bao giờ nằm trong VSIX hay project. Nó do chính extension host chạy gateway quản lý, tách khỏi manager của Bun và Python, với cùng các kiểm tra: cài release mới nhất không phải prerelease của `mewisme/camoucat-mirror`, chỉ nhận SHA-256 do GitHub công bố, chỉ giải nén khi mọi entry là file/thư mục thường nằm trong thư mục cài (không link, không thoát đường dẫn, có giới hạn dung lượng và số lượng), chương trình phải báo đúng version của release trước khi dùng. Tải bị ngắt sẽ tiếp tục từ chỗ dừng, kể cả sau khi đóng cửa sổ; **Cancel download** xóa phần đã tải. Có bản dựng cho Windows x64, Linux x64/arm64 (glibc) và macOS x64/arm64; hệ khác thì trang báo rõ và không tải gì. Cài nền theo `codemcp.assets.autoDownload`; tắt thì dùng **Retry** để cài khi cần. Khi bản cài sẵn sàng, gateway được báo vị trí chương trình; nếu bị xóa, gateway được báo là không còn.

## Lưu ý

- **Bun là quyết định về chuỗi cung ứng:** tải từ GitHub release chính thức của `oven-sh/bun` vào private storage của **host chạy runtime**, không tải vào project và không đóng trong VSIX. Có thể tắt bằng `codemcp.eval.bun.enabled` hoặc `codemcp.assets.autoDownload`.
- **`execute` chạy mã bất kỳ với quyền của user**, không phải sandbox ([Eval](../reference/eval.md)).
- Python tùy chọn; máy đã có Python dùng được thì không tải gì thêm.
- Cài package qua `pip`/`bun add` trong cell có thể chạy install script với quyền của bạn.
- Ở WSL/SSH/container, chương trình chạy trên máy remote; Linux Bun được tải tại host đó.
- Offline: version đã cài vẫn dùng được. Version thiếu chỉ có khi có mạng và Retry hoặc bật auto download.