# Eval — JavaScript và TypeScript trên Bun

**Ngôn ngữ:** [English](../../reference/eval-bun.md) · **Tiếng Việt**.

Backend Bun của `execute` chạy `js`/`ts` trong **Bun process bền vững theo session**, dùng binary Bun **do Asset Manager quản lý** và worker script đóng gói trong extension. Không sử dụng global `node` hay `bun` trên PATH; **không đóng Bun binary trong VSIX**.

**Cell là mã tùy ý**: `Bun.spawn`, đọc file, truy cập mạng, `process.exit`… có đầy đủ quyền như Bun thông thường; đây **không phải sandbox**. Cơ chế bảo vệ tập trung vào tính toàn vẹn control channel, không tự thay đổi project package và quản lý process tree.

## Availability

`probe` truy vấn managed runtime resolver, **không tự cài** và không fallback sang runtime khác. Việc khởi động kernel sẽ cài Bun còn thiếu khi được phép tải.

| Trạng thái | Ý nghĩa | Retry |
| --- | --- | --- |
| `ready` | Managed Bun và bundled worker đều tồn tại | |
| `provisioning` | Đang tải/cài Bun | Có |
| `unavailable` | Chưa cài, download fail (offline/rate limit), digest thiếu/sai, auto download off hoặc thiếu worker script | Có với lỗi tạm; không với lỗi verification/install nghiêm trọng |
| `unsupported` | Không có Bun build cho platform này | Không |

Start kernel chờ việc cài đặt tối đa 90 giây; việc cài vẫn tiếp tục khi lần chờ đó hoặc cell kết thúc. Không dùng được Bun thì start trả lý do; Python và tool khác vẫn chạy. Worker cần `Bun.Transpiler` với `replMode` để giữ declaration qua cell; đã test trên Bun **1.4.4/1.4.5**. Bun thiếu tính năng này bị từ chối khi start.

## Semantics của cell

- JS/TS dùng một worker process cho mỗi session. TypeScript type được loại khi transpile, **không hỗ trợ JSX**.
- Hỗ trợ top-level `await`, dynamic `import()`, ESM `import`, `require()`. Bare package name tìm ở managed package directory trước; relative path tính theo cwd cell. **Không có `import.meta`**.
- Var/function/class/import sống qua cell: `let counter=0` rồi cell sau `counter++`. Có thể khai báo lại cùng tên ở cell mới, kể cả `const x`; lỗi cell không rollback định nghĩa trước lỗi.
- Biểu thức cuối hiển thị: string → text, array flat objects → `table {columns,rows}`, object thường → `json`, bytes → tóm tắt hex, loại khác → `util.inspect`.
- `console.log/info/debug` → stdout; `console.warn/error` → stderr; `print` = console.log, giữ thứ tự output/result.
- Helper: `print`, `log(message,data?)`, `phase(title)` (progress), `env(key?,value?)`, `display.text/markdown/json/table/image`; `display.image(bytes|base64,mime)` gửi image.
- Bun API `Bun.file`, `Bun.spawn`, `Bun.serve`… có sẵn vì không sandbox.
- Exception trả name/message/traceback vào `cell-3.ts:4`. Code transpile được map dòng về source dựa trên token; thường chính xác, với transform phức tạp là best effort. Ẩn worker frame và managed directory. Syntax error trỏ source cell.
- Unhandled rejection/uncaught exception khi cell chạy làm cell fail; sau cell hiển thị stderr ở cell kế tiếp.
- Text dài bị cắt trước khi gửi: message của `log` 2000 ký tự, tiêu đề `phase` 500, message lỗi 8000, traceback 64 KiB. Data của log quá lớn cho một frame bị bỏ.
- Cwd của cell là workspace root đã chọn, còn worker khởi động ở managed directory với `--no-env-file` và `--no-install`: `.env`, `bunfig.toml`, `package.json` của project **không được load ngầm** và thiếu package không tự tải lúc import.
- stdout/stderr chung giới hạn **16 MiB mỗi cell**, vượt bị drop và `output-truncated`. `process.stdout.write` tôn trọng backpressure bằng `false`/`drain`. Display lớn hơn nửa frame limit (với ảnh: lớn hơn gần trọn một frame) bị bỏ kèm stderr.

## Control channel

Host ↔ worker dùng IPC của Bun `child_process` (`serialization:"json"`). Mỗi message là một chuỗi NDJSON frame dùng codec chung `{"v":1,"n":<nonce>,"q":<seq>,"t":<type>,...}`, decode bằng `FrameDecoder`. Hai phía kiểm tra version/nonce/sequence tăng/size/depth; vi phạm → dừng kernel, cell `died` với `ProtocolViolation`.

Dùng IPC thay extra pipe vì hành vi tương đương trên Windows/Linux/macOS, có message framing và backpressure; thêm FD trên Windows chỉ hỗ trợ synchronous Bun call. stdout/stderr của user đi **pipe khác**, không parse control; process cháu không inherit kênh.

Nonce không nằm trong argv/env; host gửi trong `hello` đầu, worker giữ trong closure, xóa `process.send` và biến channel trong `process.env` trước cell.

- Chuỗi giống frame in bằng `console.log`, `process.stdout.write`, `fs.writeSync(1/2)` hoặc child process chỉ là output.
- Garbage trên IPC FD hoặc nonce sai làm ngắt channel, kernel `died`.
- Code chạy cùng process có thể tìm kênh của **chính kernel** bằng cách khác hoặc crash/kill worker; không phải isolation. Nhưng host không chấp nhận frame thiếu nonce.

## Lifecycle

- `execute` áp dụng `timeoutMs` và abort signal. Ban đầu interrupt hợp tác: cell async đợi promise/timer/fetch có thể dừng `cancelled`/`timedOut` mà **giữ globals**.
- Nếu cell sync không trả lời sau grace (ví dụ `while(true){}`), kill worker và toàn bộ descendant qua process-tree killer. Result `stateLost:true` cùng termination `gone`/`survivors`/`unknown`; cell sau khởi động mới. Promise do cell cancelled để lại có thể tiếp tục trong worker nếu nó chưa bị kill, cho tới khi session được reset. Phần việc mà một cell đã kết thúc để lại không còn gọi CodeMCP tool hay cài package được: yêu cầu đó báo `Cancelled` và không bao giờ được gửi dưới danh nghĩa cell đang chạy.
- Worker tự exit/bị kill ngoài → `died`, `stateLost:true`, resolve `exited`; không replay. Các tiến trình nó để lại được dừng trước và result cho biết kết cục (`termination`). Trên Windows, tiến trình được tìm qua tiến trình cha: tiến trình có cha đã kết thúc trước worker thì không tìm được và vẫn chạy.
- `reset` khởi động worker mới, xóa mọi globals; `dispose` kill tree và trả Bun lease.

## Packages

Package được cài trong **managed environment** riêng theo kernel, `<kernel dir>/pkg` có `package.json`, lockfile, `node_modules` và cache riêng. Không đọc/ghi `package.json`, lockfile hoặc `node_modules` của workspace khi install.

```ts
const r = await bun.install(["zod@3", "@scope/pkg@^1"]); // trả tên, version, restartRequired
const { z } = await import("zod");
```

- `bun.install(specs,{scripts?})` chạy `bun add --ignore-scripts`. Từ chối spec bắt đầu `-` hoặc có control character; path/tarball/URL được chuyển nguyên sang installer.
- `{scripts:true}` bật `--trust` và lifecycle script, **phải được install policy của manager cho phép** (`installPolicy` của `createBunBackend`); nếu không có policy, script install bị từ chối, plain install được phép.
- Installer gửi progress qua `install` status, hiện trong `notes` của result; timeout mặc định **180 giây**, cancel cùng cell và kill cả process tree. Không kết nối registry → lỗi retryable, không treo. Registry config từ environment kernel và config Bun của user.
- Package mới được worker import ngay để chứng minh đã nhìn thấy. Nếu update package đã load hoặc package mới không hiện, worker bị thay **sau** cell; result `stateLost:true`, status `worker-restarted` và stderr `Worker restarted; globals cleared`. Không lặng lẽ giữ state cũ.

## Helpers

Globals: `tool`, `ToolError`, `read`, `write`, `sh`, `output`, `display`, `log`, `phase`, `runtime`, `print`, `env`, `bun.install`, `subagent`, `wait`, `workpool`, `Subagent`, `WorkPool`. Ví dụ `await tool.read_file({path})` gọi tool CodeMCP; `await tool(fn,{name,parameters})` đăng ký tool của kernel. Bridge sử dụng `tool_request` có `bridge:true`, kinds `call`/`list`/`register`/`unregister` và `tool_reply` typed. Xem [Eval: nested tool calls](eval.md). Việc cell trực tiếp dùng `Bun.spawn` hoặc `node:fs` **không đi qua bridge**.

Wait bị abort gửi `tool_request` kind `cancel`; workpool job nhận `AbortSignal` và cancel khi pool/cell kết thúc (function bỏ qua signal có thể tiếp tục như promise JS thường nhưng không còn được pool tính).

## Đóng gói và nền tảng

`scripts/bundle.mjs` bundle `src/workspace/eval/bun/worker.ts` thành `dist/eval/bun-worker.js`; `scripts/package.mjs` đóng gói worker; `verify-vsix.mjs` yêu cầu worker và từ chối **Bun/Node binary** trong VSIX.

Host khởi chạy `<managed bun absolute path> --no-install --no-env-file dist/eval/bun-worker.js` không qua shell, tại managed directory, với environment đã lọc và temp/cache riêng.

Đã xác minh: Windows 11 x64 + Bun **1.4.4**; Debian WSL2 glibc x64 + Bun **1.4.5**. Asset Manager có provision cho macOS/arm64 nhưng backend test chưa chạy trên đó.