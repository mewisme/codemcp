# Tệp định nghĩa capability

CodeMCP đọc các định nghĩa capability từ tệp JSON thuần. Việc đọc không khởi chạy gì cả: mọi
máy chủ upstream đều nằm yên cho đến khi bạn tin cậy đúng định nghĩa của nó.

## Tệp nằm ở đâu

| Phạm vi | Thư mục | Độ ưu tiên |
| --- | --- | --- |
| Global | `~/.cm` (hoặc `CODEMCP_CONFIG_DIR`) | thấp nhất |
| Dự án, dùng chung | `<root>/.agents` | |
| Dự án, riêng tư | `<root>/.cm` | |
| Lớp phủ phiên | trong bộ nhớ, theo từng cửa sổ | cao nhất; chỉ có thể tắt máy chủ |

Mỗi thư mục có thể chứa `mcp.json`, `capabilities.json`, `capabilities.lock.json` và các
[thư mục định nghĩa](#thư-mục-định-nghĩa). CodeMCP không đọc các tệp khác trong những thư mục đó
làm cấu hình, ví dụ `config.json` của sản phẩm khác.

`mcp.json`, `capabilities.json` và `capabilities.lock.json` lớn tối đa 256 KiB, lồng tối đa 32 cấp
và phải có `"schemaVersion": 1`. Trường lạ và khóa trùng lặp là lỗi.

## JSON Schema

[`schemas/`](../../reference/schemas) chứa JSON Schema (draft 2020-12) cho trình soạn thảo và công cụ:
`mcp.schema.json`, `capabilities.schema.json`, `capabilities.lock.schema.json`, một tệp cho mỗi loại
định nghĩa JSON (`agent`, `tool`, `workflow`, `profile`, `bundle`, `plugin`), cùng `rule` và `prompt`
cho front matter của hai loại Markdown. Bộ phân tích của CodeMCP chặt hơn schema: nó còn từ chối
khóa trùng lặp, bí mật, tệp quá lớn, vòng lặp trong workflow và tên không trỏ đến đâu.

## `mcp.json`

<!-- example: mcp -->
```json
{
  "schemaVersion": 1,
  "disabledServers": ["unused"],
  "servers": {
    "shadcn": {
      "transport": "stdio",
      "command": "npx",
      "args": ["shadcn@4.0.0", "mcp"],
      "env": { "LOG_LEVEL": "warn" },
      "cwd": ".",
      "toolCategories": { "list_items": "read" }
    },
    "remote": {
      "transport": "streamableHttp",
      "url": "https://example.com/mcp",
      "auth": { "type": "oauth", "credentialRef": "work", "scopes": ["read"] }
    }
  }
}
```

Id của máy chủ gồm 1 đến 32 ký tự `a-z`, `0-9` và `-`, không bắt đầu bằng `-`. Một tệp chứa tối đa
256 máy chủ.

| Trường | Áp dụng cho | Ý nghĩa |
| --- | --- | --- |
| `transport` | bắt buộc | `stdio` hoặc `streamableHttp` |
| `command`, `args`, `env`, `cwd` | stdio | tối đa 64 đối số, mỗi đối số 4 KiB, và 64 biến; `cwd` là đường dẫn tương đối và không được chứa `..` |
| `url` | HTTP | `https`, hoặc `http` đến `localhost` hay địa chỉ loopback |
| `runOn` | cả hai | `workspace` (mặc định). `ui` được nhận diện và báo là không hỗ trợ |
| `enabled` | cả hai | `false` tắt máy chủ |
| `auth` | cả hai | `none`, `bearer` (HTTP), `header` (HTTP, `name`), `env` (stdio, `variable`), `oauth` (HTTP, tùy chọn `clientId`, `scopes`). Mọi loại trừ `none` cần `credentialRef` |
| `timeoutMs` | cả hai | 1 đến 600000 |
| `tools` | cả hai | danh sách `include` và `exclude` theo tên công cụ gốc |
| `toolCategories` | cả hai | `read`, `write`, `execute` hoặc `network` cho từng công cụ |

### Bí mật

Tệp chỉ chứa tham chiếu, không bao giờ chứa bí mật. Máy chủ bị từ chối khi:

- đặt một biến có tên chứa `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL` hoặc `AUTH`;
- một đối số gán giá trị cho cờ có tên như vậy (`--api-key=...`, `--token ...`) hoặc viết thẳng
  header `Authorization` hay `Bearer`;
- URL, đối số hoặc biến chứa URL có thông tin người dùng (`postgres://user:password@host`) hoặc
  tham số truy vấn bí mật;
- một giá trị có định dạng của token phổ biến, kể cả JSON Web Token;
- có trường `token` hoặc `headers` viết trực tiếp.

## `capabilities.json`

<!-- example: capabilities -->
```json
{ "schemaVersion": 1, "disabledServers": ["unused"], "settings": { "defaultProfile": "review" } }
```

`defaultProfile` là thiết lập duy nhất. Mọi tệp nêu tên một profile đều được áp dụng, và mỗi tệp chỉ
có thể thu hẹp: tên được tìm trong phạm vi của tệp nêu nó, nên dự án không thể nới rộng mặc định
global của bạn bằng cách định nghĩa lại profile. Tên không có profile dùng được thì không cho phép gì.

## Thứ tự ưu tiên

- Một định nghĩa thay thế toàn bộ định nghĩa cùng id ở phạm vi thấp hơn. Các trường không bao giờ
  được trộn.
- `disabledServers` tắt các định nghĩa ở phạm vi của nó và thấp hơn. Phạm vi cao hơn chỉ bật lại
  được máy chủ bằng một định nghĩa đầy đủ có `"enabled": true`.
- Định nghĩa bị từ chối vẫn thay thế các định nghĩa bên dưới. Khi không đọc được cả tệp, các máy chủ
  mà nó có thể ghi đè bị chặn cho đến khi tệp được sửa.
- Tệp định nghĩa có tồn tại nhưng không được đọc (liên kết trỏ ra ngoài thư mục, không phải UTF-8, quá
  lớn, hoặc vượt giới hạn được gửi) cũng thay thế các định nghĩa cùng tên bên dưới. Khi một thư mục
  định nghĩa không được đọc trọn vẹn, mọi định nghĩa bên dưới mà nó có thể ghi đè đều không hợp lệ.
- Với nhiều thư mục gốc workspace, định nghĩa dự án thuộc về thư mục gốc của nó. Khi một id
  được định nghĩa ở nhiều nơi, mỗi mục của dự án được hiển thị là `<id>-r<thẻ>`, còn mục global giữ nguyên id. Thẻ là sáu chữ
  số hex tính từ đường dẫn của thư mục, nên không đổi khi sắp xếp lại các thư mục. Id dài được rút ngắn để cả tên vừa trong 32
  ký tự. Hãy sao chép tên từ trang Capabilities khi viết bộ chọn của profile. Máy chủ global bị một thư mục gốc tắt thì tắt cho
  cả cửa sổ.

## Tên công cụ

Công cụ upstream được hiển thị là `mcp__<server>_<tool>`, tối đa 64 ký tự trong `[A-Za-z0-9_-]`.
Khi tên phải đổi, rút ngắn hoặc bị trùng, nó kết thúc bằng sáu chữ số hex của hàm băm tên gốc.

Công cụ tùy chỉnh và workflow được hiển thị là `custom__<tên>` và `workflow__<tên>`. Khi nhiều nơi định nghĩa cùng một tên,
mỗi định nghĩa của dự án có thêm `-r<thẻ>`. Nếu kết quả dài hơn 64 ký tự, tên được rút ngắn và có
thêm sáu chữ số hex của hàm băm trước `-r<thẻ>`.

## `capabilities.lock.json`

<!-- example: capabilities.lock -->
```json
{
  "entries": {
    "bundle:review": {
      "files": {
        "rules/style.md": "sha256:aa1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0"
      },
      "source": "project"
    },
    "mcpServer:shadcn": {
      "definitionDigest": "sha256:0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0",
      "package": { "name": "shadcn", "registry": "npm", "version": "4.0.0" },
      "source": "project"
    }
  },
  "protocol": "2026-07-28",
  "schemaVersion": 1
}
```

`package` và `tools` (digest mô tả của từng công cụ) là tùy chọn. Máy chủ không được kích hoạt cho
đến khi mục khóa được phân giải lại nếu digest định nghĩa khác với mục khóa, hoặc mục khóa có
`package` mà `args` không nêu đúng `name@version` (ở đây là `shadcn@4.0.0`), dưới dạng một đối số riêng
hoặc tùy chọn chỉ gói của trình chạy (`npx --package=shadcn@4.0.0`, `uvx --from=pkg@1.2`,
`pipx run --spec=pkg@1.2`). Vì vậy gói bị khóa
cần một máy chủ stdio có đối số ghim phiên bản. `package.integrity` chỉ để tham khảo: CodeMCP không
tải gói về và không xác minh giá trị này. Lockfile không chứa đường dẫn hay bí mật, và không cấp
quyền tin cậy.

Mục `bundle:<name>` ghi lại một bundle đã cài: `source` và `files`, digest của từng tệp đã ghi theo
đường dẫn tương đối so với thư mục cấu hình. Mục này không có `definitionDigest`, `package` hay
`tools`, và không bao giờ chặn máy chủ.

## Thư mục định nghĩa

| Đường dẫn | Định nghĩa |
| --- | --- |
| `rules/<name>.md` | chỉ dẫn thêm vào ngữ cảnh |
| `prompts/<name>.md` | mẫu prompt |
| `agents/<name>.json` | agent definition cho một lượt chạy [subagent](../guides/subagent.md) |
| `tools/<name>.json` | công cụ tùy chỉnh `custom__<name>` |
| `workflows/<name>.json` | workflow `workflow__<name>` |
| `profiles/<name>.json` | bộ lọc những gì phiên nhìn thấy |
| `bundles/<name>.json` | các định nghĩa để nhập khi được yêu cầu |
| `plugins/<name>.json` | siêu dữ liệu về plugin, không bao giờ được thực thi |

`<name>` gồm 1 đến 48 ký tự `a-z`, `0-9` và `-`, không bắt đầu bằng `-`. Mỗi tệp tối đa 64 KiB, và
mỗi thư mục chứa tối đa 64 tệp của loại đó. Phạm vi cao hơn thay thế toàn bộ định nghĩa cùng tên,
kể cả bằng một tệp bị từ chối. Mọi loại đều nhận `enabled` (mặc định `true`).

Định nghĩa JSON cần `"schemaVersion": 1` và `description` dài 1 đến 1024 ký tự. Định nghĩa Markdown
bắt đầu bằng front matter tùy chọn giữa hai dòng `---`, chỉ gồm `key: value`, danh sách `[a, b]`
trên một dòng và danh sách `- item`.

### Rule và prompt

`rules/style.md`:

<!-- example: rule -->
```markdown
---
description: House style
order: 10
globs: ["src/**"]
---
Prefer early returns.
```

`prompts/review.md`:

<!-- example: prompt -->
```markdown
---
description: Review a change
arguments: [target, focus?]
---
Review {{target}}. {{focus}}
```

Rule nhận `description`, `order` (mặc định 100) và `globs` (để tham khảo). Các rule được nối theo
phạm vi, rồi `order`, rồi tên.

Prompt cần `description` và có thể khai báo `arguments`; dấu `?` ở cuối đánh dấu đối số tùy chọn.
Phần thân chỉ được dùng `{{name}}` của đối số đã khai báo. Phép thế chỉ chạy một lần: giá trị chứa
`{{...}}` được giữ nguyên.

### Agent

<!-- example: agent -->
```json
{ "schemaVersion": 1, "description": "Reviews changes", "prompt": "Review the diff.",
  "scopes": ["read"], "profile": "review", "rules": ["style"], "skills": [] }
```

`scopes` (`read`, `write`, `execute`, `network`, `control`) là giới hạn trên, không phải quyền được
cấp. `backend` vẫn được chấp nhận để file sẵn có nạp được, và không có tác dụng. `rules` nêu tên các rule của workspace; nội dung của chúng được thêm vào prompt của agent
và không rule định nghĩa nào khác tới được agent. `skills` nêu tên các skill (chính xác hoặc `prefix*`); agent chỉ thấy
và chỉ đọc được những skill đó. Bỏ một thành phần thì không lọc gì, danh sách rỗng loại bỏ tất cả. Rule hoặc skill (tên
chính xác) không tồn tại thì việc khởi động lượt chạy bị từ chối.

### Công cụ tùy chỉnh và workflow

<!-- example: tool -->
```json
{ "schemaVersion": 1, "description": "Search the docs",
  "inputSchema": { "type": "object", "properties": { "q": { "type": "string" } } },
  "tool": "search_text", "arguments": { "query": { "$arg": "q" }, "glob": "docs/**" } }
```

Công cụ tùy chỉnh chỉ gọi một công cụ native hoặc upstream đã có, theo quyền của chính công cụ đó.
`{"$arg": "x"}` được thay bằng giá trị có kiểu của thuộc tính đầu vào `x`; thành phần có đối số
không được truyền thì bị bỏ. Chuỗi không bao giờ được nội suy. `inputSchema` chỉ được tham chiếu
chính nó.

<!-- example: workflow -->
```json
{ "schemaVersion": 1, "description": "Find a symbol and read the first match",
  "inputSchema": { "type": "object", "properties": { "q": { "type": "string" } } },
  "steps": [
    { "id": "find", "tool": "search_text", "arguments": { "query": { "$arg": "q" } } },
    { "id": "open", "tool": "read_file", "dependsOn": ["find"],
      "arguments": { "path": { "$step": "find", "pointer": "/matches/0/path" } } }
  ] }
```

Workflow có 1 đến 32 `steps` dạng `{id, tool, arguments, dependsOn, onError}` (`onError` là `stop`,
mặc định, hoặc `continue`), `maxConcurrency` 1 đến 4 (mặc định 1) và `timeoutMs` tối đa 600000.
`{"$step": "id", "pointer": "/json/pointer"}` đọc kết quả của một step mà nó phụ thuộc trực tiếp
hoặc gián tiếp. Vòng lặp bị từ chối. Cả hai loại không được gọi `custom__*` hay `workflow__*`, và
step của workflow không được gọi `subagent_*` hay `execute`.

### Profile

<!-- example: profile -->
```json
{ "schemaVersion": 1, "description": "Read only", "include": ["read_file", "search_text", "mcp__gh_*"],
  "exclude": ["mcp__gh_delete*"], "skills": [], "rules": ["style"] }
```

Bộ chọn là tên chính xác hoặc `prefix*`. `include` và `exclude` lọc công cụ. `skills`, `prompts` và
`rules` chỉ lọc các loại đó khi có mặt; danh sách rỗng loại bỏ tất cả.

Profile không bao giờ lấy đi `search`, `execute`, `wait` hay `workspace_info`. Loại `execute` ra thì công cụ vẫn được liệt kê để còn gọi được công cụ khác, nhưng không chạy mã nữa.
Sau khi gateway khởi động lại, caller có thể bị thu hẹp bởi lựa chọn đã lưu hoặc profile mặc định sẽ nhận
"capabilities not synced yet" cho tới khi cửa sổ gửi lại các file.

Lựa chọn gắn với đúng định nghĩa bạn đã chọn, không chỉ với tên. Khi dự án định nghĩa một profile cùng tên, hoặc profile
dự án đã chọn thay đổi hay bị xóa, chỉ còn các công cụ cố định và phần chẩn đoán nêu rõ điều đó, cho tới khi bạn chọn lại
hoặc định nghĩa trở lại như cũ. Profile toàn cục vẫn được chọn khi bạn sửa nó, vì chỉ bạn ghi tệp đó.

### Bundle

<!-- example: bundle -->
```json
{ "schemaVersion": 1, "description": "Review setup", "version": "1.0.0", "license": "MIT",
  "files": [{ "path": "rules/style.md", "content": "Prefer early returns." }],
  "servers": { "docs": { "transport": "streamableHttp", "url": "https://example.com/mcp" } } }
```

Bundle cần `version`, `license` và `files` (`{path, content}`, đường dẫn như bảng trên, trừ
`bundles/`), và có thể chứa `servers`, `requires` (tên) và `digest`. Mỗi tệp phải tự hợp lệ.
`digest` là `sha256:` của bundle không gồm trường đó, ở dạng JSON thu gọn với khóa đã sắp xếp;
bundle không khớp với `digest` của nó sẽ bị từ chối.
Bundle không mang hook hay tệp thực thi, và việc đọc nó không kích hoạt gì.

### Plugin

<!-- example: plugin -->
```json
{ "schemaVersion": 1, "description": "Lint helpers", "version": "0.1.0", "license": "MIT",
  "homepage": "https://example.com/lint" }
```

Tệp plugin chỉ là siêu dữ liệu: `description`, `version` và `license` là bắt buộc, `homepage` là URL
`http` hoặc `https` tùy chọn. Plugin luôn được liệt kê là đã tắt, dù `enabled` ghi gì. CodeMCP không
nạp mã và không chạy gì cho nó.
