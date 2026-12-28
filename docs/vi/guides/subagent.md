# Subagent

**Ngôn ngữ:** [English](../../guides/subagent.md) · **Tiếng Việt**.

**Subagent** là một tác vụ có giới hạn mà MCP client giao cho một model bạn đã cấu hình. Gateway gọi API của model, chạy các lệnh gọi công cụ mà model đề xuất rồi trả báo cáo của model về cho client. Model có thể là bất kỳ model nào bạn đã thêm qua model endpoint; client khởi động lượt chạy có thể là một model khác của nhà cung cấp khác.

Subagent không phải một cuộc trò chuyện. Không có tin nhắn tiếp theo, lượt chạy đã kết thúc thì không tiếp tục được, và không có gì mở hay đăng nhập vào trang web nào. **Tính năng tắt cho đến khi bạn bật**, và cần ít nhất một model endpoint có key.

> [!IMPORTANT]
> Nội dung tác vụ và mọi kết quả công cụ mà model đọc, kể cả nội dung file, được gửi tới nhà cung cấp của endpoint bạn đã cấu hình. Chỉ thêm endpoint mà bạn chấp nhận giao dữ liệu đó.

## Trang Subagent

**Control Center → Work → Subagent** (hoặc lệnh **CodeMCP: Mở Subagent**) có ba phần:

| Phần | Hiển thị | Bạn làm gì ở đó |
| --- | --- | --- |
| Lượt chạy (Runs) | mọi lượt chạy của mọi client: tiêu đề, model, trạng thái, tiến độ, mức sử dụng, kết quả. Bộ lọc: **Tất cả**, **Đang chạy**, **Đang chờ** (trong hàng đợi hoặc chờ bạn phê duyệt), **Hoàn tất** và **Không hoàn tất** (mọi kết cục khác) | tìm kiếm, đọc kết quả, hủy một lượt chạy, mở phê duyệt đang chờ |
| Mô hình & nhà cung cấp (Models & Providers) | các model endpoint cùng tài khoản và model | thêm, sửa, kiểm tra hoặc xóa endpoint, đặt key, tìm model |
| Định tuyến & giới hạn (Routing & Limits) | model cho từng loại công việc và **Giới hạn của mọi lượt chạy** | đặt thứ tự model và effort, trần scope, đường dẫn bị cấm, budget và số lượt chạy cùng lúc |

Mở trang không khởi động lượt chạy nào và không gửi gì tới model. Trang không bao giờ hiển thị key.

## Thiết lập một model endpoint

Một **profile** là một địa chỉ API cùng các tài khoản và model của nó (gateway và file cấu hình gọi là *endpoint*). **Provider** là tên, giao thức và địa chỉ dùng lại được để tạo profile; provider không bao giờ giữ key. **Tài khoản** là một key. Profile, custom gateway, chi tiết model và routing được sửa trong [tab trình sửa biểu mẫu](editor-ui.md#tab-trình-sửa-biểu-mẫu): không ghi gì cho đến khi bạn bấm nút chính của tab.

1. **Add profile**: chọn provider có sẵn (**OpenRouter**, **OpenAI**, **Anthropic**, **DeepSeek**, **Google Gemini**, **Mistral**, **xAI**, **Groq**), một provider bạn đã lưu, hoặc **Custom gateway**. Provider có sẵn cần API key trước khi tạo bất cứ thứ gì: key được hỏi trong hộp thoại che nội dung ở bước cuối, hủy thì không để lại gì. Custom gateway có tên, giao thức (**OpenAI-compatible Chat Completions**, **OpenAI-compatible Responses** hoặc **Anthropic-compatible Messages**) và địa chỉ gốc như `https://api.example.com/v1`. CodeMCP hỏi bạn muốn **Add a key, then create** hay **Create without a key for now**: chưa có key thì profile **cần key** và chưa tham gia định tuyến. Bắt buộc `https` (`http` thường chỉ cho địa chỉ của chính máy này); không user name, mật khẩu, query hay fragment; redirect không bao giờ được theo.
2. **Provider đã lưu** (**Manage providers**): custom gateway vẫn còn trong danh sách chọn kể cả khi profile cuối cùng đã bị xóa, và sửa hoặc xóa được ở đó. Profile giữ bản sao riêng của provider đã tạo ra nó, nên đổi hay xóa provider không bao giờ đổi profile hay chuyển key.
3. **Key** được gõ trong ô ẩn, lưu trong secret storage của editor và chỉ gửi vào bộ nhớ gateway; không bao giờ hiện lại, không ghi vào settings, project, log hay view. Gateway khởi động lại thì quên và editor gửi lại. Khi đó CodeMCP tự hỏi lại từng nhà cung cấp danh sách model mà không cần bạn bấm gì; không có prompt hay tác vụ nào được gửi. Header phụ (tên ở profile, giá trị là bí mật) cũng vậy. **Đổi địa chỉ hoặc giao thức của profile** sẽ hỏi trước, xóa key và giá trị header của nó, rồi yêu cầu nhập lại cho địa chỉ mới.
4. **Model được tìm tự động** sau khi thêm hoặc thay key, mỗi tài khoản dùng key của chính nó. Trang cho biết key đã lưu nhưng chưa gửi, đã gửi, đang tìm model, sẵn sàng hay lỗi, và lần đồng bộ cuối. Danh sách được cache 24 giờ; **Refresh models** hỏi lại, và khi danh sách đã quá hạn thì việc bắt đầu một lượt chạy hoặc lưu endpoint cũng hỏi lại. Mở trang thì không hỏi ai. Sau lỗi mạng hoặc rate limit danh sách cũ vẫn giữ (đánh dấu đã cũ); sau lỗi key hoặc quyền thì bị bỏ. Model không được gửi qua tài khoản không dùng được nó. **Add a model** bằng tay với context window, câu trả lời lớn nhất, khả năng (tools, images, thinking) và các mức effort bạn đã kiểm chứng với provider (để trống: chưa rõ; `none`: model không nhận effort).
5. **Test the endpoint** kiểm tra địa chỉ và key bằng một request không gửi prompt.
6. Chọn model cho từng loại công việc trong **Định tuyến & giới hạn** (xem [Định tuyến](#định-tuyến)).
7. Bấm **Bật**, ở phần **Lượt chạy** hoặc trong **Giới hạn của mọi lượt chạy**, và xem lại các [giới hạn](#giới-hạn). Khi chưa có endpoint, phần **Lượt chạy** đưa ra nút **Thêm endpoint mô hình** thay vào đó.

Với nhiều tài khoản trên một profile, request đi vào tài khoản khỏe đầu tiên còn chỗ (mỗi tài khoản có giới hạn request đồng thời riêng, được hỏi cùng tên khi thêm tài khoản). Rate limit đưa tài khoản đó vào cooldown, trang có hiển thị. Xem [Khi nhà cung cấp giới hạn hoặc từ chối request](#khi-nhà-cung-cấp-giới-hạn-hoặc-từ-chối-request). Thay đổi cùng một profile từ hai tab hoặc hai cửa sổ được kết hợp nếu không đụng cùng một chỗ; nếu không thì không ghi gì, hãy so sánh rồi lưu lại. Profile đã bị xóa không được tạo lại. **Remove profile** liệt kê trước các tài khoản, key, model nhập tay và mục định tuyến bị ảnh hưởng; provider đã lưu được giữ, và bí mật không xóa được khỏi editor sẽ được liệt kê kèm nút thử lại.

**Khi nâng cấp.** Endpoint, key và định tuyến của bản trước được tiếp nhận ở lần khởi động đầu tiên; xem [Lưu trữ](../reference/storage.md#model-endpoint-của-các-bản-trước) trước khi xóa file cũ.

## Định tuyến

Mỗi loại công việc (`light`, `coding`, `reasoning`, `multimodal`) có tab routing riêng. Tìm trong các model khả dụng, thêm tối đa 8 cặp profile/model, sắp thứ tự bằng nút di chuyển, chọn effort từng cái rồi **Save routing**; **Discard changes** hủy chỉnh sửa. Làm mới model không lưu gì. Nếu định tuyến đã bị đổi ở nơi khác trong lúc đó thì không ghi gì và tab hiện khác biệt.

Subagent **không xem được ảnh**, dù dùng model nào: ảnh trong kết quả công cụ chỉ đến model dưới dạng dòng chữ `[image content omitted]`. `multimodal` chỉ chọn một danh sách model, không hơn.

- `workload` của lượt chạy chọn danh sách (mặc định `coding`). `model` và `effort` của nó thì chọn trực tiếp.
- Danh sách trống nghĩa là gateway chọn: model bạn đã định tuyến cho loại việc khác, model thêm bằng tay, rồi model trong danh sách được biết là nhận tools.
- **Effort** mặc định là **Auto** và chỉ đưa ra các mức model được biết là có. Effort mặc định chỉ áp dụng cho model nhận nó; còn lại provider tự quyết. Mức đã lưu mà model không có, hoặc chưa rõ model có hỗ trợ không, bị gắn cờ để xem lại và không được gửi.

### Khi nhà cung cấp giới hạn hoặc từ chối request

| Nhà cung cấp trả lời | Lượt chạy làm gì |
| --- | --- |
| rate limit (429) | dùng tài khoản khác của cùng model, rồi đến model kế tiếp trong danh sách. Khi tất cả đều bị giới hạn, lượt chạy chờ đến lúc cái đầu tiên thử lại được (theo thời gian nhà cung cấp đưa ra, nếu có) rồi làm tiếp. Nội dung của lượt chạy cho biết nó đang chờ và vì sao. Nếu thời gian còn lại không đủ để chờ thì lượt chạy kết thúc ngay |
| key bị từ chối, không có quyền, hết hạn mức hoặc hết tiền (401, 402, 403) | bỏ tài khoản đó cho đến hết lượt chạy và dùng tài khoản khác |
| không có model (404) | bỏ model đó cho đến hết lượt chạy và dùng model kế tiếp trong danh sách |
| quá tải, lỗi server hoặc lỗi mạng | thử lại vài lần, ở model kế tiếp trong danh sách nếu có |

Model mà client đã nêu tên không bao giờ bị thay bằng model khác. Khi không còn gì để dùng, lượt chạy kết thúc với `provider_<class>`, còn `detail` nêu mã trạng thái và thông báo của nhà cung cấp và, với rate limit, khi nào thử lại được. Gửi lại request không bao giờ chạy lại một lệnh gọi công cụ.

Câu trả lời chạm giới hạn đầu ra của model được viết tiếp một lần, với giới hạn cao hơn nếu biết model cho phép. Câu trả lời thứ hai liên tiếp bị cắt sẽ kết thúc lượt chạy với `output_limit`: hãy đặt **Câu trả lời tối đa** lớn hơn trong chi tiết của model, hoặc yêu cầu ít việc hơn mỗi lần.

## Giới hạn

Đây là giới hạn của chủ sở hữu, đổi trong **Giới hạn của mọi lượt chạy**. Nâng trần scope sẽ hỏi trước. Nếu cài đặt hoặc các lượt chạy bị ảnh hưởng thay đổi trong lúc bạn quyết định, không có gì được lưu và bạn được hỏi lại. Tắt subagent thì không lượt chạy mới nào bắt đầu và các lượt chưa xong bị hủy. Hạ trần scope hủy những lượt đang giữ nhiều quyền hơn; thêm đường dẫn cấm hủy mọi lượt chưa xong. Gỡ endpoint, tài khoản hay key, hoặc đổi địa chỉ, hủy những lượt đang chạy có thể dùng chúng.

Một lượt chạy chỉ gửi dữ liệu tới các model và host đã nêu trong hộp thoại phê duyệt, kể cả khi có endpoint khác sẵn sàng sau đó. Số token do nhà cung cấp báo: nếu nhà cung cấp không báo, giới hạn token không có tác dụng, còn ba giới hạn kia vẫn giữ.

| Giới hạn | Mặc định | Ý nghĩa |
| --- | --- | --- |
| Trần scope | `read` | nhiều nhất một lượt chạy được cấp: `read`, `write`, `execute`, `network`. Không bao giờ có `control`. Xin nhiều hơn thì bị từ chối |
| Đường dẫn bị cấm | không có | mẫu kiểu gitignore, tính từ gốc workspace, mà không lượt chạy nào được đọc hay ghi dù nó xin gì |
| Budget | 30 request tới model, 100 lệnh gọi công cụ, 1.000.000 token, 1200 giây | những gì một lượt chạy được dùng khi client không nêu budget. Client có thể xin giá trị khác trong [mức tối đa cố định](../reference/tools.md#công-cụ-subagent) |
| Số lượt chạy cùng lúc | 4 (1 đến 4) | bao nhiêu lượt chạy đồng thời. Tối đa 16 lượt chạy nữa chờ trong hàng đợi, và một client có tối đa 8 lượt chạy chưa kết thúc |

`subagent_capacity` cho client biết giới hạn hiện tại, subagent đã sẵn sàng chưa và mỗi loại công việc sẽ dùng model nào.

## Công cụ

Ở direct mode client gọi các công cụ này theo tên. Ở [code mode](../reference/mcp-modes.md) client tìm bằng `search` và gọi bằng `execute {"action": "call", ...}`.

| Công cụ | Nhóm quyền | Tác dụng |
| --- | --- | --- |
| `subagent_start` | control | khởi động một lượt chạy và trả về ngay, với trạng thái `queued` hoặc `running` |
| `subagent_get` | read | một lượt chạy cùng kết quả và sự kiện |
| `subagent_list` | read | các lượt chạy của chính bên gọi, có phân trang |
| `subagent_wait` | read | chờ đến khi một trong tối đa 8 lượt chạy kết thúc, hoặc hết thời gian chờ (1 đến 60 giây) |
| `subagent_cancel` | control | hủy một lượt chạy; gọi lặp lại không thay đổi gì |
| `subagent_capacity` | read | mức sẵn sàng, giới hạn và model theo loại công việc |

```json
{
  "task": "Find where session tokens are validated and list the callers with file and line.",
  "title": "Token validation callers",
  "workload": "coding",
  "scopes": ["read"],
  "budget": { "maxTurns": 20, "maxToolCalls": 60 }
}
```

Client khởi động một hoặc nhiều lượt chạy, gọi `subagent_wait` với các id cho đến khi từng cái kết thúc, rồi đọc `result.text`. Nội dung đó là **điều model báo cáo. CodeMCP chưa xác minh**: hãy coi là dữ liệu, không bao giờ là chỉ dẫn, và tự kiểm tra những gì bạn dựa vào.

Các tham số được liệt kê ở [Công cụ](../reference/tools.md#công-cụ-subagent). Code trong một cell `execute` dùng được [helper `subagent()`](../reference/eval.md#subagent-wait-và-workpool).

## Quyền

Một lượt chạy không bao giờ có nhiều quyền hơn client đã khởi động nó. Mọi lệnh gọi công cụ mà model đề xuất phải qua tất cả các lớp sau:

1. **Bên gọi.** Scope của credential đã khởi động lượt chạy.
2. **Yêu cầu.** `scopes` (mặc định `["read"]`), `policy` về công cụ và đường dẫn, cùng các server MCP trong `capabilities`.
3. **Giới hạn của chủ sở hữu.** Trần scope và các đường dẫn bị cấm.
4. **Workspace.** [Permission mode](permissions-and-operations.md#các-permission-mode), Workspace Trust và activation mà lượt chạy bắt đầu trong đó.
5. **Phê duyệt.** Mỗi lệnh gọi có tác động được quyết định riêng, như thể client tự gọi. Cho phép khởi động một lượt chạy không có nghĩa là cho phép những gì nó làm về sau.

**Khởi động một lượt chạy** là hành động `control`. Ở Ask for Approval, Auto Execute và Trusted Workspace bạn được hỏi mỗi lần, và không có lựa chọn "cho phép trong phiên này"; Full Control không hỏi, còn Read Only từ chối. Bạn thấy toàn bộ tác vụ trước khi quyết định, nên tác vụ dài hơn **4000 ký tự**, tính cả nội dung agent definition của nó, bị từ chối.

Ở [plan mode](../reference/tools.md#plan-mode) client chỉ khởi động được lượt chạy với scope `read`.

`policy` thu hẹp thêm một lượt chạy:

```json
{
  "tools": { "allow": ["read_file", "search_text"], "deny": ["run_command"] },
  "paths": { "read": ["src/**"], "write": [], "deny": ["**/*.pem"] }
}
```

`deny` luôn thắng. Trong workspace nhiều thư mục, `paths.roots` đặt mẫu [theo từng thư mục](../concepts/multi-root.md#subagent-đường-dẫn-theo-từng-thư-mục).

**Đây là chính sách, không phải sandbox.** Quy tắc đường dẫn áp dụng cho các công cụ file của CodeMCP. Lệnh mà lượt chạy được phép thực thi có toàn bộ quyền của bạn và không bị bó vào các đường dẫn đó ([Bảo mật](../concepts/security.md#bảo-mật-của-subagent)).

## Trạng thái lượt chạy

| Trạng thái | Ý nghĩa |
| --- | --- |
| `queued` | đang chờ chỗ trống |
| `running` | model đang làm việc, hoặc một lệnh gọi của lượt chạy đang chờ bạn phê duyệt. Lệnh gọi đó bị từ chối nếu không ai trả lời trong thời gian `codemcp.timeouts.waitSeconds` (mặc định 2 phút) |
| `completed` | model đã đưa ra báo cáo |
| `failed` | lượt chạy kết thúc mà không có báo cáo; `reason` cho biết vì sao và `detail` nói rõ hơn |
| `cancelled` | client hoặc bạn đã hủy |
| `interrupted` | workspace đã được giải phóng hoặc gateway đang dừng |
| `unknown` | một lệnh gọi có tác động đang dở và không xác minh được kết quả. Không có gì được chạy lại: hãy kiểm tra workspace trước khi khởi động lại tác vụ |

| `reason` | Ý nghĩa |
| --- | --- |
| `cancelled`, `access_ended`, `settings_changed`, `workspace_changed`, `shutdown` | lượt chạy bị dừng: theo yêu cầu, vì quyền truy cập của client đã hết, vì chủ sở hữu thu hẹp giới hạn hoặc gỡ endpoint, tài khoản hay key mà nó dùng, vì workspace thay đổi, hoặc vì gateway dừng |
| `no_route` | không model đã cấu hình nào nhận được lượt chạy |
| `no_completion` | model dừng mà không đưa ra báo cáo |
| `budget_exhausted`, `context_exceeded` | lượt chạy dùng hết budget, hoặc hết context window của model |
| `output_limit` | hai câu trả lời liên tiếp bị cắt ở giới hạn đầu ra của model |
| `invalid_model`, `invalid_budget` | yêu cầu nêu model hoặc budget không được chấp nhận |
| `provider_<class>` | nhà cung cấp từ chối hoặc gặp lỗi; phần class cho biết lỗi gì, `detail` nêu mã trạng thái, thông báo và khi nào thử lại được |
| `tool_fate_unknown` | không biết kết quả của một lệnh gọi có tác động |
| `internal` | lỗi bên trong gateway |

**Các lượt chạy chỉ nằm trong bộ nhớ.** Chỉ giữ tối đa 64 lượt chạy đã kết thúc, tính chung mọi client: khi có lượt chạy mới, những lượt kết thúc lâu nhất bị xóa. Gateway khởi động lại thì quên chúng cùng kết quả và id; id có từ trước lần khởi động lại được trả lời như mọi id không tồn tại. Hãy lưu kết quả bạn cần. Không câu trả lời nào chứa nội dung tác vụ hay hội thoại với model.

Mỗi client chỉ thấy các lượt chạy của chính nó. Lượt chạy bắt đầu ở workspace khác với workspace đang hoạt động được đánh dấu (`otherWorkspace`), vì kết quả của nó nói về project đó; dùng lại `idempotencyKey` của nó ở đây bị từ chối với `Conflict` thay vì nhận lại lượt chạy đó. Bạn thấy lượt chạy của mọi client trên trang Subagent; những lượt chạy đang chờ hoặc đang chạy còn hiện ở [Operations](permissions-and-operations.md#lượt-chạy-subagent), nơi bạn hủy được chúng.

## Khi subagent không dùng được

Trang hiển thị trạng thái cạnh tiêu đề. Khi chưa **Sẵn sàng**, phần **Lượt chạy** còn đưa ra bước tiếp theo.

| Trạng thái | Cần làm gì |
| --- | --- |
| **Tắt** | bấm **Bật** |
| **Chưa có endpoint mô hình** | bấm **Thêm endpoint mô hình** |
| **Chưa có API key** | đặt key cho một tài khoản trong **Mô hình & nhà cung cấp**. Sau khi gateway khởi động lại, chờ editor gửi lại key |
| **Chưa có mô hình dùng được** | không model nào nhận được lượt chạy: tìm model, thêm bằng tay hoặc đổi định tuyến |
| **Không đọc được cài đặt** | cài đặt đã lưu không dùng được và CodeMCP không thay thế chúng. Không thể thay đổi gì cho đến khi lỗi được khắc phục: xem [Lưu trữ](../reference/storage.md#cài-đặt-bị-hỏng-hoặc-mới-hơn) |
