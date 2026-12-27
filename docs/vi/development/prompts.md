# Viết prompt cho CodeMCP

**Ngôn ngữ:** [English](../../development/prompts.md) · **Tiếng Việt**.

Mọi văn bản do CodeMCP viết mà model đọc đều nằm trong `prompts/`: mô tả tool, help guide, workflow prompt. **Rust vẫn là nguồn sự thật duy nhất** về tên/schema/category của tool. File Markdown chỉ cung cấp mô tả, không thể thêm, sửa hoặc cấp phép tool.

```text
prompts/
  tools/<tool_name>.md         # mô tả tools/list; mỗi tool một file, không front matter
  guides/<section>/<topic>.md  # codemcp://help/<section>/<topic>; front matter + Markdown
  workflows/<name>.md          # tên MCP prompt; front matter + template
  manifest.json                # ĐƯỢC TẠO TỰ ĐỘNG, KHÔNG SỬA TAY
```

`crates/prompts` embed file bằng `build.rs` (nội dung sai gây build fail); `scripts/prompts.mjs` validate/generate; `extensions/codemcp/src/workspace/prompt-bundle.generated.ts` đóng gói help guides cho workspace host. Cargo/validator không cần internet, Bun hoặc Python.

## Mô tả tool

- Viết **1–5 câu**, văn bản thuần, tối đa **4000 byte** (thường chỉ vài trăm byte). Nói tool làm gì, khi nào chọn nó thay vì tool tương tự.
- Giữ các lưu ý không thể suy ra từ JSON Schema mà ảnh hưởng cách gọi: revision/staleness, side effect, dữ liệu không đáng tin cậy, trường hợp từ chối.
- Không nhắc lại type/range/default của tham số; không hứa hẹn chính xác approval UI. Công cụ effectful chỉ nên ghi **subject to the permission mode**.
- Chỉ kết thúc bằng `Help: codemcp://help/<id>.` khi guide có thông tin thực sự bổ sung. Test kiểm soát tổng kích thước mô tả, chi tiết dài nên viết trong guide.

Khi thêm tool: định nghĩa ở `crates/gateway/src/tools.rs` với mô tả `doc("<name>")`, tạo `prompts/tools/<name>.md`, thêm guide nếu cần, chạy `node scripts/prompts.mjs generate`. Thiếu hoặc dư file đều làm test thất bại.

## Help guides

```markdown
---
title: Plain title
summary: One line, no colon followed by a space unless quoted
tools:
  - exact_tool_name
guides:
  - related/guide-id
---
# Title
```

Front matter là tập con YAML nghiêm ngặt: scalar, `true`/`false`, block list, và `arguments` list trong workflow; không được có key lạ hoặc trùng. Guide là Markdown nguyên bản tối đa **24 KiB**, ngoại trừ guide `template: true` dùng biến host-attested từ `crates/prompts/src/vars.rs` (hiện chỉ `status`).

Link guide khác bằng `codemcp://help/<id>`, tên tool đặt trong backtick. Validator từ chối tên tool không tồn tại (kể cả từ có backtick bắt đầu bằng family tool), guide link lạ, guide không đi tới được từ `guides/index.md`, workflow không được nhắc tại đó, đường dẫn local, chuỗi giống credential, ký tự Bidi/zero-width. Chỉ mô tả những gì đã xác minh trong source, không bịa tool/helper/runtime.

## Workflow prompt

Front matter gồm `title`, `description`, `tools` và `arguments` (`name`, `description`, `required`). Body là template với:

- `{{ name }}`: in argument đã khai báo thành một chuỗi được escape và có dấu nháy.
- `{% if name %}`, `{% if not name %}`, `{% else %}`, `{% endif %}`: điều kiện.
- `{% raw %}...{% endraw %}`: nội dung braces nguyên dạng.

Không có expression, filter, include hoặc tag khác. Variable không khai báo/tag không hỗ trợ làm build fail. Nội dung workflow nên là kế hoạch gọi những tool hiện có theo thứ tự **read-only trước**; chỉ thực hiện thao tác effectful khi người dùng yêu cầu và vẫn chịu permission mode; coi mọi kết quả tool là dữ liệu **không đáng tin**. Truy xuất prompt **không tự chạy** workflow.

## Lệnh

| Lệnh | Mục đích |
| --- | --- |
| `pnpm run validate:prompts` | Validate file và kiểm tra generated files có đồng bộ (không cần build) |
| `pnpm run verify:prompts` | Validate + kiểm tra đầy đủ danh mục tool với gateway đã build (`--print-tools`); chạy sau build Rust |
| `pnpm run generate:prompts` | Tạo lại `prompts/manifest.json` và bundled guides |
| `pnpm run prompt-stats` | Dung lượng description/guide; token chỉ ước tính bằng `ceil(bytes/4)` do không có tokenizer nhúng, chỉ so sánh kết quả cùng cách đo |

Test: `cargo test -p codemcp-prompts` (parse/render, golden cases chung `crates/prompts/tests/render-cases.json`), `cargo test -p codemcp-mcp --test prompts` (cả hai kỷ nguyên giao thức), `cargo test -p codemcp-gateway --test protocol -- prompt_catalogue:: prompts_http::`, và `pnpm exec vitest run extensions/codemcp/test/help.test.ts extensions/codemcp/test/prompts-validator.test.ts` (TypeScript renderer/golden, digest bundle, `resource_read`, negative cases).