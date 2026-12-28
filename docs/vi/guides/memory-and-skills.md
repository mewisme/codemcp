# Skills, context và memory

**Ngôn ngữ:** [English](../../guides/memory-and-skills.md) · **Tiếng Việt**.

Mọi tính năng ở đây chạy trên **workspace host** (máy thực sự chứa project), được MCP client truy cập theo cùng danh mục tool/chính sách như các tool khác, và không ghi vào repository.

## Skills

Theo chuẩn **Agent Skills**: file `SKILL.md` với YAML front matter. `name` bằng tên directory (chữ thường, số, dấu gạch nối, tối đa 64), `description` bắt buộc tối đa 1024; hỗ trợ tùy chọn `argument-hint`, `user-invocable`, `disable-model-invocation`, `context`.

| Phạm vi | Đường dẫn (đúng thứ tự tìm kiếm) |
| --- | --- |
| Project (mỗi workspace root) | `.cm/skills`, `.github/skills`, `.claude/skills`, `.agents/skills` |
| Personal (home của workspace host) | `~/.copilot/skills`, `~/.claude/skills`, `~/.agents/skills`, `~/.cm/skills` |

**Ưu tiên:** trong một workspace root, kỹ năng khớp đầu tiên được dùng và kỹ năng của project đứng trước personal. Các root khác nhau không bao giờ che kỹ năng của nhau: mỗi kỹ năng được liệt kê kèm root của nó, và `skill_read` cần `root` hoặc `rootId` khi nhiều root có cùng tên. Kỹ năng personal vẫn được liệt kê khi còn root chưa có kỹ năng cùng tên. Thứ tự thư mục là lựa chọn của CodeMCP. Khi tắt `codemcp.capabilities.enabled`, `.cm/skills` và `~/.cm/skills` không được đọc. `skill_list` / **CodeMCP: List Skills** hiển thị skill nào bị shadow và lý do skill không hợp lệ không được load.

**Progressive disclosure:** `skill_list` trả tên và mô tả; `skill_read` trả body và danh sách resource (cũng nhận `/skill-name`), hoặc một resource text. **Không cài, tải hoặc chạy** nội dung. Parser YAML cố ý nghiêm ngặt: chỉ `key: value` cấp trên, không chấp nhận anchor, alias, tag, nesting hoặc key trùng. Directory và resource sau khi resolve link phải nằm trong folder skill, file giới hạn kích thước. **Chưa có installer/updater skill**.

## Project context

`project_context` và **CodeMCP: Show Context Preview** ghép thông tin từ nguồn cụ thể, có provenance:

| Nguồn | Budget | Cache |
| --- | --- | --- |
| Project instructions (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`) | 16 KiB | Cache; buffer editor chưa lưu được ưu tiên |
| Memory: các entry `instruction` và `preference`, entry bạn đã xác minh là quy tắc | 8 KiB | Không cache |
| Skills (tên và mô tả) | 4 KiB | Cache |
| Editor (active file, selection, open/unsaved files) | 8 KiB | Không cache |
| Diagnostics (error/warning từ LSP) | 4 KiB | Không cache |
| Git status | 4 KiB | Cache |
| Workspace tree 2 cấp | 8 KiB | Cache |

Tổng budget mặc định **32 KiB** (`maxBytes` từ 2–200 KiB). Section quá lớn bị cắt còn vừa ngân sách hoặc drop khi không đủ chỗ, luôn có báo cáo. Mỗi nguồn có `bytes`, `budget`, `cached`, `ms` và `origin`; dữ liệu nhạy cảm được masking. Cache invalidated bởi file watcher, document edits, folder changes và xóa khi workspace/generation thay đổi.

**Không có background indexer**: workspace idle/inactive không tự xử lý. Search code chỉ chạy theo yêu cầu bằng `search_text`. Context chỉ trả cho caller yêu cầu, không tự upload.

## Memory

Mỗi workspace identity có SQLite riêng ở `<globalStorage>/memory/<identity>.sqlite` (WAL) trong storage riêng của workspace extension. Database ràng buộc với identity; mở bằng identity khác bị từ chối. Chuyển dữ liệu qua workspace chỉ bằng **adopt** hoặc **import** do người dùng yêu cầu. Schema version 1 (`PRAGMA user_version`), migration idempotent; database do bản mới hơn ghi sẽ được báo và **giữ nguyên**.

```text
memories(rowid, id, scope session|workspace|user, session,
         kind fact|observation|preference|instruction,
         text, tags, source user|assistant|tool|import,
         principal, confidence 0..1, verified, created_at, updated_at)
memories_fts  -- FTS5 text + tags, porter + unicode61, trigger đồng bộ
meta(workspace_identity, …)
```

Scope `user` đánh dấu các mục về bạn; chúng cũng chỉ nằm trong bộ nhớ của workspace này.

Mỗi entry có provenance. Entry từ MCP caller được đánh dấu assistant claim **chưa xác minh**, confidence tối đa **0.7**; chỉ người dùng trong editor UI xác nhận verified. Khi non-user sửa text đã verified, verification bị gỡ. Actor do **host** xác định, không tin argument do caller tự khai.

Text tối đa **8192 ký tự**; credential (API key, token, private key, JWT, `password=...`) bị từ chối. Tối đa **5000 durable entries** (đầy sẽ báo full, không xóa ngầm) và **500 session entries** (evict entry cũ nhất). Search dùng FTS5 BM25, hòa điểm theo độ mới. Query được chuyển thành cụm từ đã quote nên FTS syntax không có ý nghĩa. Benchmark debug 20.000 entry, từ hiếm: FTS5 khoảng 0,5 ms so với full scan 15,7 ms.

**CodeMCP: Manage Memory…** liệt kê, thêm, sửa, verify, xóa, export, import. Lệnh này nạp 100 mục mới nhất của mỗi kho; **Hiện các bộ nhớ cũ hơn** ở cuối danh sách nạp các mục tiếp theo. Sửa bởi user biến nó thành verified fact. Import/export là thao tác file rõ ràng; import kiểm tra lại, bỏ secret, đánh dấu unverified và chỉ thêm. **Adopt** copy durable entries từ database khác khi di chuyển project. Mục được adopt cũng là bản nhập chưa xác minh, kể cả mục bạn đã xác minh: hãy xác minh lại mục cần giữ làm quy tắc. Import hoặc adopt vượt quá sức chứa (5000 mục) thì không thêm mục nào.

## Chưa hỗ trợ / giới hạn

- Không có vector embeddings do chưa có provider và privacy policy phù hợp; chỉ lexical search.
- Không có skill installer, không tìm skill trong virtual root không phải `file`.
- Skill personal lấy từ home của **workspace host**, không phải máy UI nếu dùng Remote.
- Session memory dựa trên session ID do caller cung cấp; không tự nhận biết ranh giới session.