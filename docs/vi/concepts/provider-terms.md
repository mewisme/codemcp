# Điều khoản nhà cung cấp và mức hỗ trợ

**Ngôn ngữ:** [English](../../concepts/provider-terms.md) · **Tiếng Việt**.

Các điều khoản được đối chiếu với trang chính thức vào **09/12/2026**. Điều khoản có thể thay đổi; hãy kiểm tra lại trước khi dựa vào thông tin này. Không nâng mức hỗ trợ chỉ vì kiểm thử thành công với trang mock.

| Nhà cung cấp | Trang | Điều khoản liên quan | Mức hỗ trợ |
| --- | --- | --- | --- |
| ChatGPT Web | `chatgpt.com` | [OpenAI Terms of Use](https://openai.com/policies/terms-of-use), hiệu lực 01/01/2026: cấm tự động/chương trình trích xuất dữ liệu hoặc Output, né rate limit hay biện pháp bảo vệ | `blocked_by_terms` với chat tự động hoặc thu thập output; `interactive_chat` và `interactive_login` được hỗ trợ |
| Claude Chat | `claude.ai` | [Anthropic Consumer Terms](https://www.anthropic.com/legal/consumer-terms), hiệu lực 08/10/2025: cấm truy cập tự động/phi con người trừ trường hợp API key hoặc được cho phép rõ ràng; cấm scraping và vượt biện pháp bảo vệ | `blocked_by_terms` với chat tự động/thu thập output; `interactive_chat` và `interactive_login` được hỗ trợ |

**Chế độ riêng tư (theo tài liệu trợ giúp chính thức cùng ngày):**

- ChatGPT **Temporary Chat**: không lưu vào history, không dùng để huấn luyện khi còn temporary; lưu tối đa 30 ngày phục vụ an toàn. Chọn Personalized/Unpersonalized trước tin nhắn đầu; thao tác Save biến nó thành chat thông thường.
- Claude **incognito chat**: không lưu history hoặc memory, không dùng huấn luyện, mặc định giữ 30 ngày; mở bằng biểu tượng ghost trong chat mới ngoài project.

**CodeMCP tuân thủ các giới hạn của interactive chat như sau:**

- Extension không tự gửi prompt hay đọc phản hồi từ provider bằng script. Người dùng tự gửi và copy/paste trong browser tab mà extension mở.
- Đăng nhập do người dùng thực hiện. Khi bạn chủ động chọn **Verify**, extension chỉ kiểm tra read-only trạng thái trang đã đăng nhập trong tab đang mở; không trích xuất hội thoại hoặc Output. Nếu muốn tắt cả kiểm tra này, đặt `codemcp.providers.verifyInContext=false`.
- Không dùng CLI, model API hoặc API-key mode để thay cho hội thoại web.
- Do đó không có unattended web subagent cho đường chat task thông thường. Engine trả `provider_blocked` thay vì giả vờ thực thi.

## Ngoại lệ: managed ChatGPT Web agent

CodeMCP có **managed agent** tùy chọn: script có thể nhập nội dung vào ChatGPT Temporary Chat và đọc tool call qua connector của bạn. OpenAI Terms of Use (01/01/2026) cấm trích xuất tự động dữ liệu/Output và vượt hạn chế; không tìm thấy ngoại lệ riêng cho Temporary Chat. Vì vậy **theo câu chữ hiện hành, hoạt động này không phù hợp với điều khoản**.

Tính năng này không được OpenAI hỗ trợ, **mặc định tắt**, chỉ bật khi người dùng xác nhận cảnh báo qua `acknowledgeTerms`; có thể hỏng bất kỳ lúc nào giao diện web đổi. Ngoại lệ không thay đổi phân loại: chat task thông thường vẫn `interactive_chat`; Claude Chat unattended vẫn `blocked_by_terms` và không phải backend managed. Xem [Chat tasks và managed agents](../guides/chat-tasks-and-managed-agents.md).