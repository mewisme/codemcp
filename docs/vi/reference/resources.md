# Resources và giao thức `codemcp://`

**Ngôn ngữ:** [English](../../reference/resources.md) · **Tiếng Việt**.

CodeMCP công bố dữ liệu read-only bằng URI `codemcp://`. URI chỉ là **tên tham chiếu**, **không tự cấp quyền**. Đọc resource áp dụng cùng kiểm tra như tool `resource_read`: scope Read, active workspace/activation, Workspace Trust và quyền owner của object. Namespace này **không thể** start, stop, send hoặc write; các hành động đó ở tool như `process_cancel`, `subagent_cancel`, `git_commit_apply`, phải qua approval riêng.

| Cách đọc | Kết quả |
| --- | --- |
| Tool `resource_read(uri,offset,maxBytes,expectedChecksum)` | UTF-8 phân trang, có `mimeType`, `totalBytes`, `checksum`, `complete`, `nextOffset`. `resource_list` liệt kê shape; dùng được từ mọi MCP client |
| Native MCP `resources/list`, `resources/templates/list`, `resources/read` | Liệt kê reference cố định/template. Một số client không expose resource cho model; khi đó dùng tool. Cần scope `read` |

## Các họ URI

| URI | Nội dung | Kiểu dữ liệu |
| --- | --- | --- |
| `codemcp://` | Mục lục host | `text/markdown` |
| `codemcp://workspace/info`, `/active`, `/roots` | Workspace facts, context manifest, roots theo index/name không lộ path | `application/json` |
| `codemcp://tools`, `codemcp://tools/<name>` | Danh mục tool credential có quyền dùng, category/description/schema, từ gateway ngay cả khi không có workspace | `application/json` |
| `codemcp://capabilities`, `codemcp://capabilities/<id>` | Khả năng hiện có và lý do unavailable | `application/json` |
| `codemcp://skills/<name>[/<path>]` | Skill và resources | `text/markdown` hoặc media type theo file |
| `codemcp://memory/<id>` | Memory của workspace | `application/json` |
| `codemcp://processes`, `/<processId>`, `/<processId>/output` | Process của caller và output giữ lại | `application/json`, `text/plain` |
| `codemcp://proposals/<id>`, `codemcp://git/plans/<id>` | Edit proposal/diff/commit plan | `text/plain`, `application/json` |
| `codemcp://plans`, `codemcp://plans/<planId>`, `/approved`, `/revisions/<n>`, `/comments`, `/ledger` | Work plan của workspace đang hoạt động: danh sách, bản mới nhất, bản đã duyệt hoặc một revision bất biến (đúng byte Markdown), comment review, ledger. Plan thuộc về workspace, không thuộc một caller | `application/json`, `text/markdown` |
| `codemcp://git/roots/<rootId>/diff`, `/status`, `/commits/<sha>` | Cùng trạng thái Git cho một [root](../concepts/multi-root.md) cụ thể | `text/x-diff`, `application/json` |
| `codemcp://git/diff`, `/status`, `/commits/<sha>`, `/drafts/<id>` | Git root đầu tiên, commit và draft | `text/x-diff`, `application/json` |
| `codemcp://changes`, `codemcp://changes/<id>` | Change metadata và attribution | `application/json` |
| `codemcp://problems`, `codemcp://problems/<id>` | Lỗi người dùng gửi từ editor, nội dung như `problem_trace` (message là dữ liệu không đáng tin) | `application/json` |
| `codemcp://execute/kernels`, `codemcp://execute/kernels/<kernelId>` | Kernel của caller, chỉ state/counter, chỉ xuất hiện khi host chạy được code | `application/json` |
| `codemcp://artifacts/<id>` | Output command dài của caller | `text/plain` |
| `codemcp://help/<id>` | Help guide embed ([Prompts](prompts.md)) | `text/markdown` |

Process/plan/draft/change/artifact ID thuộc **caller tạo ra**. ID của caller khác, ID không tồn tại và ID hết hạn bị từ chối giống nhau; không lộ qua list/completion.

## Ngữ pháp URI

Tối đa 256 ký tự; segment thường gồm chữ, số, `.`, `_`, `:`, `-`, tối đa 128 ký tự. Không percent-decode, không query/fragment. Từ chối `%`, `?`, `#`, backslash, `@`, `..`, segment rỗng, family viết hoa và control char. URI không bao giờ được fetch trên mạng, mở bởi OS hoặc biến thành tool tùy ý.

## Phân trang và phiên bản

- `offset` là byte offset UTF-8, page không cắt giữa ký tự; result trả offset thực tế.
- `checksum` bao phủ toàn văn bản. Khi đọc trang tiếp, truyền `expectedChecksum`; nếu nội dung đổi, trả `Conflict` và **không trả page**, tránh ghép hai version. Đọc lại từ offset 0.
- `sourceComplete:false` nghĩa là source vẫn tăng (process/artifact); `droppedChars` là số ký tự bị bỏ đầu buffer.
- `sourceTruncated:true` nghĩa là tool phía sau resource đã cắt kết quả ở giới hạn riêng của nó (diff trên 1 MiB, patch của commit trên 1 MB, file skill trên 256 KiB, hơn 100 thay đổi được ghi). Khi đó `complete:true` chỉ cho biết bạn đã đọc hết phần được trả; muốn lấy phần còn lại, gọi tool với phạm vi hẹp hơn, ví dụ `paths` của `git_diff`.
- Resource trên 8 MiB trả `PayloadTooLarge`; dùng `process_output` / `artifact_read` để paging.
- `resources/read` native trả tối đa 262144 byte; resource dài trả trang đầu với `_meta` gồm `codemcp/partial:true`, `codemcp/nextOffset`, `codemcp/totalBytes` và `codemcp/checksum`. Tiếp tục bằng `resource_read`. Nguồn bị cắt được đánh dấu `codemcp/sourceTruncated:true` tại đó.
- Unknown URI trả `-32602` (`-32002` ở legacy) và cùng thông báo để không lộ dữ liệu.

## Completion và subscription

`completion/complete` chỉ có cho `codemcp://help/{+topic}` và trả ID của help guide có sẵn, như nhau cho mọi caller. Không suggest object ID. Chưa có resource subscription hay list-changed notification: quảng bá `subscribe:false` và `listChanged:false`; `resources/subscribe` và `subscriptions/listen` bị từ chối. Muốn biết thay đổi thì đọc lại hoặc so `checksum`.

## Quy tắc truy cập

Bảng kiểm tra ở `crates/gateway/src/resources.rs` (hàm `need` và `FAMILIES`) ánh xạ từng family tới yêu cầu quyền; áp dụng cho cả tool `resource_read` và native `resources/read`. Lượt chạy [subagent](../guides/subagent.md) chỉ đọc được family nếu cũng có thể gọi tool tương ứng, tránh resource trở thành alias quyền rộng hơn. Family không nhận diện bị từ chối (**fail closed**). Danh sách và completion chỉ hiện shape/guide ID cố định, không bao giờ lộ object IDs.

## Không hỗ trợ

Không có resource `codemcp://` cho bảng command embedded shell, downloaded runtime asset, operations, settings hoặc external providers — sử dụng tools của chúng. Với multi-root workspace, `codemcp://git/diff`, `/status` và `/commits/<sha>` đọc root đầu tiên; root khác dùng `codemcp://git/roots/<rootId>/...` hoặc tool `git_*` có tham số `root`.