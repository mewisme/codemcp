# Điều khoản nhà cung cấp và mức hỗ trợ

**Ngôn ngữ:** [English](../../concepts/provider-terms.md) · **Tiếng Việt**.

Các điều khoản được đối chiếu với trang chính thức vào **09/12/2026** (điều khoản và `robots.txt` của Google vào **15/12/2026**). Điều khoản có thể thay đổi; hãy kiểm tra lại trước khi dựa vào thông tin này. Không nâng mức hỗ trợ chỉ vì kiểm thử thành công với trang mock.

| Nhà cung cấp | Trang | Điều khoản liên quan | Mức hỗ trợ |
| --- | --- | --- | --- |
| ChatGPT Web | `chatgpt.com` | [OpenAI Terms of Use](https://openai.com/policies/terms-of-use), hiệu lực 01/01/2026: cấm tự động/chương trình trích xuất dữ liệu hoặc Output, né rate limit hay biện pháp bảo vệ | `blocked_by_terms` với chat tự động hoặc thu thập output; `interactive_chat` và `interactive_login` được hỗ trợ |
| Claude Web | `claude.ai` | [Anthropic Consumer Terms](https://www.anthropic.com/legal/consumer-terms), hiệu lực 08/10/2025: cấm truy cập tự động/phi con người trừ trường hợp API key hoặc được cho phép rõ ràng; cấm scraping và vượt biện pháp bảo vệ | `blocked_by_terms` với chat tự động/thu thập output; `interactive_chat` và `interactive_login` được hỗ trợ |
| Gemini Web | `gemini.google.com` | Google Terms of Service và Generative AI Additional Terms of Service, đọc ngày 15/12/2026 (`policies.google.com/terms`): cấm truy cập tự động vi phạm `robots.txt`, trong đó `/app/` và `/chat/` bị disallow | `blocked_by_terms` với chat tự động hoặc thu thập output; `sign_in_only`: người dùng tự đăng nhập tài khoản, chỉ managed backend tự nguyện bật (bên dưới) dùng nó; không có chat task tương tác |

**Chế độ riêng tư (theo tài liệu trợ giúp chính thức cùng ngày):**

- ChatGPT **Temporary Chat**: không lưu vào history, không dùng để huấn luyện khi còn temporary; lưu tối đa 30 ngày phục vụ an toàn. Chọn Personalized/Unpersonalized trước tin nhắn đầu; thao tác Save biến nó thành chat thông thường.
- Claude **incognito chat**: không lưu history hoặc memory, không dùng huấn luyện, mặc định giữ 30 ngày; mở bằng biểu tượng ghost trong chat mới ngoài project.

**CodeMCP tuân thủ các giới hạn của interactive chat như sau:**

- Extension không tự gửi prompt hay đọc phản hồi từ provider bằng script. Người dùng tự gửi và copy/paste trong browser tab mà extension mở.
- Đăng nhập do người dùng thực hiện. Khi bạn chủ động chọn **Verify**, extension chỉ kiểm tra read-only trạng thái trang đã đăng nhập trong tab đang mở; không trích xuất hội thoại hoặc Output. Nếu muốn tắt cả kiểm tra này, đặt `codemcp.providers.verifyInContext=false`.
- Không dùng CLI, model API hoặc API-key mode để thay cho hội thoại web của chat task.
- Web agent tự động không thuộc đường này: chúng chỉ tồn tại dưới dạng các backend managed opt-in bên dưới, một ngoại lệ riêng do chủ sở hữu quyết định.

## Ngoại lệ: managed web agent (ChatGPT Web, Claude Web, Gemini Web)

CodeMCP có các **managed agent** tùy chọn: script nhập nội dung vào chat web của nhà cung cấp và đọc các tool call mà model thực hiện qua **connector của chính bạn**. Với cả ba nhà cung cấp, việc này **trái điều khoản theo câu chữ hiện hành** (hoặc, với Gemini, nằm ngoài những gì site cho phép client tự động mở), nên mỗi backend:

- là **quyết định và rủi ro của riêng bạn**: nhà cung cấp không hỗ trợ, có thể hỏng bất kỳ lúc nào trang đổi và có thể khiến tài khoản bị hạn chế;
- **mặc định tắt**, bật từng backend một bằng thiết lập tường minh nhắc lại tuyên bố này (`acknowledgeTerms`, thời điểm xác nhận được lưu), và không bao giờ được bật bởi thứ gì khác;
- không bao giờ bị điều khiển vượt qua challenge, và không bao giờ được bấm nút phê duyệt hay xác nhận của chính nhà cung cấp.

| Backend | Điều khoản đã đọc | Vì sao nằm ngoài điều khoản | Giới hạn |
| --- | --- | --- | --- |
| `chatgpt-web` | OpenAI Terms of Use, hiệu lực 01/01/2026 | cấm "automatically or programmatically extract[ing] data or Output" và vượt hạn chế; không tìm thấy ngoại lệ riêng cho Temporary Chat | không có ngoài scope của chủ sở hữu |
| `claude-web` | Anthropic Consumer Terms, hiệu lực 08/10/2025 | cấm truy cập "through automated or non-human means, whether through a bot, script, or otherwise" trừ khi dùng API key hoặc được cho phép rõ ràng | không có ngoài scope của chủ sở hữu |
| `gemini-web` | Google Terms of Service (`policies.google.com/terms`) và `gemini.google.com/robots.txt`, đọc ngày 15/12/2026 | điều khoản cấm truy cập tự động vi phạm `robots.txt`, và file này disallow `/app/` và `/chat/` | chỉ đọc: Google đòi xác nhận thủ công cho thao tác ghi và CodeMCP không bao giờ bấm |

Ngoại lệ không thay đổi mức phân loại của đường chat task ở trên: `interactive_chat` vẫn là mức của chat task, vốn vẫn không bao giờ gửi hay đọc bằng script.

## Cách được hỗ trợ: model API endpoint

Backend `model-api` gọi **API** của nhà cung cấp (OpenAI Chat Completions, OpenAI Responses, Anthropic Messages và các server tương thích) bằng API key của chính chủ sở hữu. Đó là cách điều khoản của nhà cung cấp dự liệu, nên không cần xác nhận và là cách khuyến nghị để chạy agent tự động. Nó vẫn mặc định tắt, key không rời secret storage của editor và bộ nhớ gateway, và task cùng các file agent đọc được gửi tới endpoint bạn cấu hình (approval nêu tên host).

Xem [chat tasks và managed agents](../guides/chat-tasks-and-managed-agents.md) và [agent backends](../guides/agent-backends.md).
