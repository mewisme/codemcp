# Khắc phục sự cố

**Ngôn ngữ:** [English](../troubleshooting.md) · **Tiếng Việt**.

| Hiện tượng | Nguyên nhân và cách khắc phục |
| --- | --- |
| Một cửa sổ báo `inactive` | Cửa sổ khác đang giữ active workspace. Chọn **Activate Here**; đợi effectful call hoàn tất, nếu handoff bị chặn thì reconcile ([Điều phối](concepts/coordination.md)). |
| Workspace `blocked` | Có lời gọi với kết quả chưa xác định. Kiểm tra workspace và chạy **CodeMCP: Reconcile Blocked Workspace** ([Phục hồi](concepts/coordination.md#phục-hồi)). |
| "Một cửa sổ khác vẫn chạy phiên bản CodeMCP khác" | Bản cập nhật extension mới có hiệu lực ở cửa sổ này trước. Tải lại hoặc đóng các cửa sổ kia; cửa sổ này sẽ tự kết nối, hoặc kết nối ngay khi chạy **Khởi động lại Gateway** ([Phục hồi](concepts/coordination.md#phục-hồi)). |
| "Cần cập nhật CodeMCP" dưới tên workspace và trên status bar | Phiên bản CodeMCP mới hơn đã ghi coordinator DB nên phiên bản này không mở. Cập nhật extension rồi reload window; trước đó CodeMCP không tự thử lại. Database được giữ nguyên, đừng xóa ([Lưu trữ](reference/storage.md#nâng-cấp)). |
| Không thể Deactivate | Còn process, test, debug, browser session hoặc effectful call của MCP. Dùng trang Operations hoặc **Stop eligible & Deactivate** ([Quyền và thao tác](guides/permissions-and-operations.md)). |
| Lệnh ghi/chạy bị từ chối mà không xuất hiện approval | Trang phê duyệt phải hiển thị **toàn bộ** nội dung sắp chạy. Chia nhỏ lệnh dài hoặc tập thay đổi; tránh control character và bidirectional text. |
| Không đọc được `.env`, key file | Các file credential và symlink dẫn tới chúng không bao giờ được trả qua read, search hoặc outline ([Tools](reference/tools.md)). |
| Bị permission mode chặn | Chế độ hiện tại từ chối loại tool này. `Read Only` chặn tất cả effectful call. Thay bằng **CodeMCP: Set Permission Mode…** khi có quyền. |
| Local endpoint không trả lời | Local HTTP mặc định tắt. Bật `codemcp.localHttp.enabled` và copy connection mới; token đổi mỗi lần bật ([Local HTTP](connections/local-http.md)). |
| Tunnel mãi `retrying` | Connector Cloudflare dùng QUIC/UDP; bị chặn UDP không thể `ready` vì chưa có fallback HTTP/2 ([Cloudflare](connections/cloudflare.md)). |
| OAuth báo Authorization failed | Consent xuất hiện trong cửa sổ giữ active workspace. Không có workspace active → gateway deny ngay; kích hoạt workspace trước ([OAuth](connections/oauth.md)). |
| Browser tools báo Unavailable | Camoufox chưa được cài, đang tải hoặc không có cho nền tảng này. Mở Runtimes & Assets (hoặc Control Center → Browser) để cài hoặc cài lại; không trình duyệt nào khác được dùng ([Browser](guides/browser.md)). |
| Memory hoặc AST search unavailable | Native module không load được trên host. File, search, edit, Git và command tools vẫn có thể hoạt động. Xem Diagnostics. |
| Subagent không khởi động | Subagent tắt mặc định và cần một model endpoint có key. Trang Subagent cho biết còn thiếu gì ([Subagent](guides/subagent.md#khi-subagent-không-dùng-được)). |
| Mất một lượt chạy subagent hoặc kết quả của nó | Các lượt chạy nằm trong bộ nhớ và bị quên khi gateway khởi động lại. |
| Kết nối gateway thất bại vì một phiên bản CodeMCP khác đang chạy, hoặc native module báo build mismatch | Extension, gateway và native module phải khớp version/protocol. Tải lại hoặc đóng các cửa sổ còn chạy phiên bản kia; nếu vẫn lỗi, cài lại một gói đồng nhất ([Releasing](development/releasing.md)). |
| Test báo `unknown method` hoặc `native module missing` | Gateway/native module staging cũ. Sau khi sửa Rust chạy `node scripts/build-native.mjs --debug`; sau khi sửa TypeScript chạy `pnpm build:ts` ([Build và test](development/building-and-testing.md)). |
| `cargo build` báo thiếu `cmake` | CMake không có trên `PATH`; grammar WebAssembly trong `crates/ast` build wasmtime C API bằng CMake. |

**CodeMCP: Copy Diagnostics** sao chép thông tin chẩn đoán đã được che dữ liệu nhạy cảm (đường dẫn local, query URL, chuỗi token), phù hợp để đính kèm báo cáo.