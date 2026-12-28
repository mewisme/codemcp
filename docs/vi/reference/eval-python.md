# Eval — Python kernel

**Ngôn ngữ:** [English](../../reference/eval-python.md) · **Tiếng Việt**.

`execute` với `language:"py"` chạy từng cell trong một **CPython process được giữ lại** cho mỗi session.

> **Cell Python là thực thi mã tùy ý** với toàn bộ quyền của user mở VS Code: có thể đọc file, chạy chương trình và dùng mạng. Kênh điều khiển bảo đảm tính toàn vẹn **giao thức**, **không phải sandbox**. Duyệt `execute` call nghĩa là duyệt mã đó.

## Python nào được chọn?

Candidate hợp lệ **đầu tiên** được dùng:

1. **Interpreter cấu hình rõ ràng:** đường dẫn tuyệt đối đến file executable, vượt qua version probe. Nếu đã cấu hình nhưng unusable → kernel unavailable, **không fallback**. Workspace setting bị bỏ qua nếu workspace chưa trusted.
2. Environment lúc mở editor: `VIRTUAL_ENV`, rồi `CONDA_PREFIX`.
3. `.venv` hoặc `venv` của project chứa thư mục cell, phải có `pyvenv.cfg`.
4. `python3` rồi `python` từ `PATH`, cuối cùng Windows launcher `py -3`; bỏ qua Microsoft Store stub trong WindowsApps.

Mỗi candidate được probe không qua shell, timeout **8 giây**; cache theo path/size/mtime. Hỗ trợ **CPython 3.9–3.14**; PyPy và version khác unavailable. Khi không cấu hình interpreter và không candidate nào dùng được, CodeMCP tải CPython hỗ trợ mới nhất từ release của [`astral-sh/python-build-standalone`](https://github.com/astral-sh/python-build-standalone) (bản `install_only_stripped`), xác minh, tự cập nhật và giữ không bị dọn khi kernel đang chạy (nguồn `managed`). Việc tải theo `codemcp.assets.autoDownload`; nếu tắt và chưa tải gì thì status nêu lý do (không lộ path), các tool khác và Bun vẫn hoạt động. Xem [Runtimes & Assets](../guides/runtimes-and-assets.md#python).

## Cách kernel chạy

Lệnh `python -u -X utf8 runner.py`, runner standard-library-only đi kèm tại `dist/eval/python/runner.py`. POSIX chạy process group riêng. Environment được manager lọc, thêm `PYTHONUNBUFFERED=1`, `PYTHONIOENCODING=utf-8`. User site-packages không bị tắt nên package cài `--user` vẫn import được; kernel không tự ghi vào đó.

**Control channel:** hai inherited pipe FD **3** (host → kernel) và **4** (kernel → host) chứa NDJSON frame `{"v":1,"n":<nonce>,"q":<seq>,"t":<type>,…}`. Host/kernel xác minh version, nonce, sequence tăng, `maxFrameBytes` và nesting depth. Vi phạm → kill kernel, cell trả `ProtocolViolation`. Nonce chỉ nằm trong frame private đầu tiên, không ở argv/env. stdin là null device nên `input()` luôn `EOFError`. Runner chuyển control descriptor thành non-inheritable, process con không nhận chúng.

**Output:** `print`, `sys.stdout`, `sys.stderr`, `sys.stdout.buffer` được gửi thành frame `stdout`/`stderr` theo thứ tự. Output của child process/native code dùng pipe stdout/stderr **khác**, host đọc nhưng không parse như frame. Cuối cell runner ghi end marker ngẫu nhiên lên hai pipe trước frame `done` để quy output về đúng cell. Tiến trình con tạo bằng fork (`os.fork`, `multiprocessing` kiểu fork) bỏ control channel: nội dung nó in, log hoặc display đi vào hai pipe đó dưới dạng text, nó không gọi được tool CodeMCP và tự thoát nếu chạy tới cuối cell. Chunk tối đa **16 KiB**; có backpressure và budget default **32 MiB/cell**, phần vượt bị drop kèm `output_truncated`/số byte. Display quá lớn bị thay bằng thông báo.

**Rủi ro còn lại:** code cell chạy chung process với runner, về lý thuyết có thể tìm FD/nonce và giả mạo frame thuộc **kernel đó**. Đó là hệ quả của arbitrary code; không thể truy cập kernel session khác.

## Semantics của cell

- Globals giữ qua nhiều cell. Cho phép top-level `await` trên một retained asyncio event loop, nên object và task bền vững; background task chỉ tiến triển khi một cell chạy.
- Biểu thức cuối được display trừ khi kết thúc `;`; `None` không hiển thị. `dict`/`list` JSON-safe → `json`, pandas/polars DataFrame → `table` (200 dòng đầu), PIL/Matplotlib → PNG `image`; còn lại `repr` dạng text. Matplotlib dùng backend `Agg`, render figure mở sau mỗi cell. Library tùy chọn, nếu render lỗi thì fallback text.
- Helpers: `display(obj)`, `display_markdown(text)`, `display_json(obj)`, `display_image(bytes_or_path, mime="image/png")`.
- Error trả `failed` gồm `name`, `message`, traceback tới `<cell:N>` hoặc `<title>`, dòng đúng và ẩn runner frames. Những định nghĩa trước lỗi vẫn tồn tại, **không replay**. `sys.exit(n)` dừng cell (nonzero trả `exitCode`) nhưng giữ kernel. Interrupt → cancel/timedOut.
- Cwd đầu cell do manager chọn, nhưng `%cd` còn hiệu lực đến khi manager chọn folder khác. `%reset` hoặc manager reset/restart xóa globals; reset còn khôi phục cwd/env/event loop; `sys.modules` vẫn có cache module.

## Interrupt, timeout và escalation

Cancel/timeout gửi frame `interrupt`. Kernel tạo `KeyboardInterrupt` ở main thread (POSIX `pthread_kill(SIGINT)`, Windows in-process SIGINT kể cả `time.sleep`). Nếu cell unwind bình thường: `cancelled`/`timedOut` với `stateLost:false`, globals giữ nguyên.

Nếu không dừng sau grace mặc định **2 giây**, host kill cả process tree (`terminateTree`: POSIX process group; Windows `taskkill /T` và verify), trả `stateLost:true` kèm `termination` (đã xác minh). Handle tiếp theo báo `died` và manager mở kernel mới, **không chạy lại cell cũ**. Trên Windows, `subprocess.run` chờ child lâu có thể cần escalation. Kernel tự crash, `os._exit` hoặc bị kill → `died`, state lost; các tiến trình nó để lại được dừng trước và `termination` cho biết kết cục. Trên Windows, tiến trình được tìm qua tiến trình cha: tiến trình có cha đã kết thúc trước kernel thì không tìm được và vẫn chạy.

## Magics

Một dòng bắt đầu `%name` hoặc `!` chỉ được hiểu là magic khi cell không phải Python hợp lệ theo cách thông thường. Magic lạ trả `MagicError: unknown magic %name`.

| Magic | Hoạt động |
| --- | --- |
| `%pip …` | Chạy `python -m pip` của interpreter đã chọn, không dùng shell; lọc `PIP_USER`, `PIP_TARGET`… khỏi môi trường. Nội dung `install`/`uninstall` nằm trong `notes` của result; nội dung `list`/`show`/`freeze`/`check` in ra là output của cell. Các lệnh cho phép: `install`, `uninstall`, `list`, `show`, `freeze`, `check`. **Managed mặc định** cài vào `<kernel dir>/site` và thêm `sys.path`/`PYTHONPATH` (không thay user env); `list`/`freeze` chỉ đọc folder này. `uninstall`/`show`/`check` cần `--env project`. |
| `%pip --env project …` | Cài vào interpreter virtual environment thật khi project install được phép; **không** cài vào shared Python. Từ chối `--user`, `--target/-t`, `--prefix`, `--root`, `--home`, `--python`, `--break-system-packages`, `config`/`cache`/`download`… Có thể dùng `--no-index --find-links DIR` offline. |
| `%load PATH` | Đọc file UTF-8 tối đa **4 MiB** và thực thi trong globals; sau khi resolve symlink phải ở trong workspace. |
| `%run PATH [args]` | Chạy script như `__main__` trong namespace riêng với `sys.argv`, copy tên public sang session. Không giới hạn path (đây vẫn là code execution). |
| `%cd [dir]`, `%pwd`, `%ls [dir]` | Đổi/in cwd, liệt kê folder (folder có `/`). |
| `%env`, `%env NAME`, `%env NAME=VALUE` | Xem/đọc/đặt environment của kernel và child. |
| `%time STMT`, `%%time` | Đo CPU/wall time, vẫn echo value. |
| `%timeit [-n N] [-r R] STMT`, `%%timeit` | Chạy lặp, tự chọn loop count nếu không đặt; báo thời gian tốt nhất mỗi vòng. |
| `%who`, `%whos` | Tên biến hoặc bảng tên/type/giá trị rút gọn. |
| `%reset [-f]` | Xóa globals, không hỏi xác nhận. |
| `%matplotlib [inline\|agg]` | Chấp nhận, chỉ chọn `Agg` (figure luôn render inline). |
| `!command` | Chạy qua platform shell (`/bin/sh`, `cmd.exe`) với stdin đóng; stream output; exit nonzero ghi stderr, không raise. |
| `%%bash`, `%%sh` | Chạy body qua `bash`/`sh` trên `PATH`; Windows có thể là Git Bash/WSL, nếu thiếu sẽ fail. |

Không hỗ trợ và trả lỗi rõ: magic khác, `%load_ext`, `%%writefile`, `%%capture`, `%debug`, `%edit`, `x = %magic` và input prompt.

## Helper và bridge

Builtins: `tool`, `ToolError`, `read`, `write`, `sh`, `output`, `display`, `log`, `phase`, `runtime`, `subagent`, `wait`, `workpool`, `Abort`, `Subagent`, `WorkPool`. Nhóm cuối xem [Eval — subagent](eval.md#subagent-wait-và-workpool). `await tool.<name>(...)` trả awaitable cũng có `.result()`; `read`/`write`/`sh` block đến khi trả lời hoặc stop. Mọi nested tool call vẫn qua gateway/approval.

Kernel gửi `tool_request` và nhận `tool_reply` qua kênh control riêng; frame có nonce và cell ID. Wait bị abandon do abort/KeyboardInterrupt gửi `tool_request` kind `cancel` để host cancel nested call; workpool được đợi/cancel trước khi kết thúc cell.

## Backend API

`createPythonBackend(deps)` tại `src/workspace/eval/python/index.ts` triển khai `EvalBackend`. `probe()` trả `ready` cùng version hoặc `unavailable` với lý do không lộ path. `start(spec)` resolve interpreter theo directory, trả `KernelHandle` hoặc `ProtocolError(UnsupportedCapability)`. `resolve(cwd)` trả executable và nguồn `configured`, `active-env`, `project`, `system` cho UI.