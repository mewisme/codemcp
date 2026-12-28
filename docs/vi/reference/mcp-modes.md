# Chế độ MCP: code và direct

**Ngôn ngữ:** [English](../../reference/mcp-modes.md) · **Tiếng Việt**.

CodeMCP trình bày công cụ cho client MCP theo một trong hai chế độ. Chế độ quyết định client thấy và được gọi tên công cụ nào
trong `tools/call`. Nó không bao giờ thay đổi quyền của caller.

| Chế độ | Công cụ công khai | Dùng khi |
| --- | --- | --- |
| `code` (mặc định) | `search` và `execute` | muốn giảm ngữ cảnh do danh sách công cụ: client tìm công cụ khi cần và có thể gộp lời gọi trong code |
| `direct` | toàn bộ công cụ gốc, gồm [`execute`](eval.md) | client thích gọi từng công cụ theo tên |

Thiết kế lấy cảm hứng từ mô hình khám phá công cụ kết hợp chạy code mà Cloudflare mô tả là Code Mode. Đây là bản triển khai
riêng của CodeMCP, chạy trên runtime Python và Bun cục bộ và cơ chế phân quyền của CodeMCP. Nó không phải Cloudflare Workers và
không có sandbox tương đương: **cell code chạy với quyền của user đang mở editor** (xem [Execute](eval.md)).

## Chọn chế độ

- Bạn đổi setting `codemcp.mcp.mode` (`code` hoặc `direct`, phạm vi machine) trong Settings hoặc Control Center. Cửa sổ đẩy giá
  trị bạn đặt rõ ràng lên gateway khi kết nối và đẩy mọi thay đổi sau đó. Cửa sổ chỉ có giá trị mặc định thì không đổi gì.
- Gateway lưu chế độ đang áp dụng trong file `mcp-mode` của thư mục state, nên mọi cửa sổ và lần khởi động lại đều giống nhau.
  Cài mới là `code`.
- `CODEMCP_MCP_MODE=code|direct` ép chế độ lúc gateway khởi động, dành cho CI và test.

Control Center (Settings và Connections) hiển thị chế độ đang áp dụng, số công cụ gốc và số công cụ công khai, và việc client còn
cần kết nối lại hay không.

## Chuyển chế độ

- Phiên MCP mới và request stateless dùng chế độ mới ngay.
- Phiên MCP legacy đang có (đã `initialize`) giữ chế độ lúc bắt đầu cho tới khi kết nối lại, nên danh sách công cụ, chỉ dẫn và
  lời gọi của nó nhất quán.
- Client phải kết nối lại để làm mới chỉ dẫn và danh sách công cụ đã cache. Server không gửi thông báo list-changed.
- Gateway nhớ danh sách công cụ mỗi client lấy lần gần nhất. Control Center (Tổng quan, Cài đặt, Kết nối, Có gì mới)
  nêu tên client chưa lấy danh sách hiện tại, cho đến khi client lấy lại hoặc bạn chọn **Đánh dấu đã xong**. Connector từ
  xa đã dùng trước khi cập nhật cũng được nêu; client cục bộ chỉ được nêu sau khi đã lấy danh sách. ChatGPT giữ danh sách
  đã lấy: hãy làm mới connector ở đó, rồi bật và lưu các action mới (CodeMCP không nhìn thấy bước này).
- Không thứ gì đang chạy bị huỷ. Plan mode, permission mode, scope, approval và giới hạn của subagent không đổi.

## `search`

Tra cứu chỉ đọc trên danh mục công cụ gốc. Không chạy gì, không cấp quyền gì: chỉ liệt kê công cụ mà credential và vai trò của
caller được phép khám phá.

| Argument | Ý nghĩa |
| --- | --- |
| `query` | Bắt buộc, 1–256 ký tự: việc cần làm, hoặc đúng tên công cụ |
| `limit` | 1–20, mặc định 5 |
| `category` | Chỉ công cụ `read`, `write`, `execute`, `network` hoặc `control` |
| `detail` | `summary` (mặc định) hoặc `schema` để thêm input schema |

Phần text có một dòng cho mỗi kết quả (`name({bắt buộc, tuỳ chọn?}) [category] tóm tắt`) và cách gọi. `structuredContent` là
`{results, total}`; mỗi kết quả có `name`, `title`, `category`, `summary`, `signature`, thêm `inputSchema` khi
`detail: "schema"`. `query` đúng bằng tên công cụ trả về đúng công cụ đó kèm `description` và `inputSchema`. `total` đếm mọi kết
quả khớp, không chỉ số được trả về. Các schema trong một câu trả lời xếp hạng dùng chung 64 KiB: kết quả vượt mức đó không có
`inputSchema`, phần text nói rõ bao nhiêu, và tìm đúng tên công cụ thì nhận được schema.

```json
{ "query": "find text in files", "limit": 3 }
```

## `execute`

| `action` | Argument | Điều xảy ra |
| --- | --- | --- |
| `run` (mặc định) | [argument của cell](eval.md): `language`, `code`, ... | cell Python, JavaScript hoặc TypeScript chạy trong kernel giữ trạng thái |
| `call` | `tool`, `args` (object, mặc định `{}`) | gọi đúng một công cụ; không khởi động runtime |

`call` chính là lời gọi công cụ được nêu: input schema của nó kiểm tra `args`, category của nó quyết định scope, permission mode
và approval, và hộp hỏi nêu tên nó. Không thể `call` tới `search` hoặc `execute`. Credential chỉ có scope `read` dùng được `call`
cho công cụ đọc; không chạy được code hay gọi công cụ category khác. Plan mode áp dụng theo công cụ đích: đọc được, ghi và chạy
cell bị từ chối.

```json
{ "action": "call", "tool": "read_file", "args": { "path": "README.md" } }
```

Các điều khiển runtime là công cụ bình thường, trong code mode gọi qua `call`:

```json
{ "action": "call", "tool": "execute_status", "args": {} }
{ "action": "call", "tool": "execute_interrupt", "args": { "sessionId": "default", "language": "py" } }
```

`execute_sessions` và `execute_reset` cũng vậy.

`wait`, công cụ dùng để [chờ phê duyệt](../guides/permissions-and-operations.md#chờ-phê-duyệt), cũng gọi như thế. Câu trả lời
`pending_approval` ghi sẵn lời gọi cần thực hiện trong `next`, đúng theo chế độ của request:

```json
{ "action": "call", "tool": "wait", "args": { "action": "approval", "approvalId": "ask-..." } }
```

### Lỗi

- Request sai dạng (`tool`/`args` đi với `run`, argument thừa với `call`, thiếu `tool`, công cụ không tồn tại, argument bị schema
  đích từ chối) là lỗi JSON-RPC invalid params.
- Trong code mode, gọi thẳng tên công cụ gốc trong `tools/call` là lỗi unknown tool, nhắc dùng `execute` (kết nối lại nếu danh sách
  công cụ đã cũ).
- Lời gọi bị từ chối hoặc thất bại là kết quả có `isError`: `Forbidden`, `ApprovalDenied`, plan mode, `NotActive`..., giống direct.

### Chạy code

Trong cell, `tool.<name>(...)` gọi công cụ gốc; `read`, `write`, `sh` bọc `read_file`, `write_file`, `run_command`. Mỗi nested call
được quyết định và hỏi riêng; đồng ý chạy cell không đồng ý gì cho công cụ nó gọi. Xem
[Gọi CodeMCP tool từ cell](eval.md#gọi-codemcp-tool-từ-cell).

Python:

```json
{ "language": "py", "code": "hits = await tool.search_text(query=\"TODO\", glob=\"src/**/*.ts\", maxResults=50)\nprint(hits.text)" }
```

```python
status = await tool.git_status()
print(status.text)
print(len(read("package.json")))
```

JavaScript:

```js
const hits = await tool.search_text({ query: "TODO", glob: "src/**/*.ts", maxResults: 50 });
console.log(hits.text);
```

TypeScript:

```ts
const paths: string[] = ["package.json", "README.md"];
const sizes = await Promise.all(paths.map(async (p) => ({ path: p, length: (await read(p)).length })));
console.log(sizes);
```

## Subagent và prompt lỗi

Các [công cụ subagent](tools.md#công-cụ-subagent) là native tool bình thường: ở code mode, chúng được tìm bằng `search` và gọi bằng
`execute {"action":"call",...}`. Prompt lỗi được copy nêu `problem_trace`
và `get_diagnostics` là lời gọi trực tiếp ở direct mode và là lời gọi `execute` ở code mode; khi cửa sổ chưa biết chế độ, prompt
mô tả cả hai.

## Chuyển từ `eval`

- Công cụ runtime `eval` nay là `execute`; `eval_sessions`, `eval_status`, `eval_interrupt`, `eval_reset` là `execute_sessions`,
  `execute_status`, `execute_interrupt`, `execute_reset`. Không có alias: gọi tên cũ sẽ lỗi.
- Resource đổi tên theo công cụ: `codemcp://eval/kernels` nay là `codemcp://execute/kernels`, các guide `codemcp://help/eval/...` là
  `codemcp://help/execute/...`. Địa chỉ cũ lỗi như mọi địa chỉ không tồn tại.
- Setting `codemcp.eval.*` không đổi.
- Policy công cụ đã lưu của agent nêu công cụ `eval` vẫn áp dụng cho công cụ `execute` tương ứng.
- Code mode là mặc định. Nếu client cần thấy mọi công cụ, đặt `codemcp.mcp.mode` thành `direct` và kết nối lại.
