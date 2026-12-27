# Hạ tầng capability

Máy chủ MCP upstream và các file định nghĩa (rules, prompts, agents, tools, workflows, profiles, bundles, plugins,
skills) được xây dựng thế nào, đã quyết định gì, chưa hỗ trợ gì và cách quay lại. Người dùng đọc
[hướng dẫn Capabilities](../guides/capabilities.md); định dạng file ở
[Cấu hình capability](../reference/capability-config.md); mô hình đe dọa ở
[Bảo mật](../concepts/security.md).

## Các phần

| Phần | Vai trò |
| --- | --- |
| `crates/capability-config` | Parser và resolver thuần (không đọc file, không dùng mạng): phạm vi, thứ tự ưu tiên, digest, lockfile, chẩn đoán |
| `crates/upstream` | MCP client trên SDK: stdio và Streamable HTTP, OAuth, giới hạn kích thước và thời gian, dọn cây tiến trình |
| `crates/gateway/src/capabilities` | Trust, kết nối, registry công cụ động, governance, profile, công cụ tổng hợp và workflow |
| `extensions/codemcp/src/workspace/capabilities` | Đọc và ghi file (trust, giới hạn đường dẫn, buffer chưa lưu, git) và gửi snapshot có giới hạn cho gateway |

## Quyết định

- **ADR-1 Vị trí.** Gateway, workspace host và file dự án nằm trên cùng một máy. `runOn` nhận `workspace` (mặc định);
  `ui` là chẩn đoán, không phải đường chạy. Máy chủ stdio do gateway khởi động.
- **ADR-2 Bộ máy cấu hình.** Phân tích và hợp nhất nằm trong một crate thuần. Workspace host đọc, ghi mọi file và đẩy
  nguồn bằng `capabilities.sync`.
- **ADR-3 SDK.** `rmcp` (chỉ client, ghim đúng phiên bản) nằm sau một crate bọc duy nhất `codemcp-upstream`, chỉ đàm phán
  `2026-07-28`.
- **ADR-4 Tên.** `mcp__<server>_<tool>`, `custom__<name>`, `workflow__<name>`, tối đa 64 ký tự; tên phải làm sạch, quá
  dài hoặc trùng được thêm hậu tố băm. Lời gọi được định tuyến bằng bảng liên kết, không bao giờ bằng cách tách tên. Tên
  động không thể che tên native.
- **ADR-5 `~/.cm`.** Phần mềm khác cũng lưu file ở đó, nên CodeMCP chỉ đọc tên của mình (`mcp.json`,
  `capabilities.json`, `capabilities.lock.json` và các thư mục định nghĩa) và không bao giờ ghi file lạ.
- **ADR-6 Phân loại.** Công cụ upstream là `network` trừ khi định nghĩa nói khác. Annotation của upstream chỉ được hiển
  thị, không được áp dụng. Chỉ phạm vi global được hạ loại; phạm vi nào cũng được nâng.
- **ADR-7 Trust.** Máy chủ, công cụ dự án hay workflow dự án không hoạt động cho tới khi chủ sở hữu trust đúng digest
  định nghĩa (với phạm vi dự án, trong workspace đó). Mọi thay đổi cần trust lại. Tắt hoặc gỡ một định nghĩa làm lộ ra
  định nghĩa thấp hơn cùng tên không kết nối định nghĩa đó cho tới khi được trust lại. Trong workspace VS Code không tin
  cậy, định nghĩa dự án không bao giờ được chạy.
- **ADR-8 Cố ý không hỗ trợ.** Xem [bên dưới](#chưa-hỗ-trợ).
- **ADR-9 Khoảng trống không được nới quyền.** Profile đã chọn được lưu trong state riêng của gateway
  (`capability-profiles.json`), cùng với việc đã có profile mặc định. Cho tới khi cửa sổ gửi lại nguồn, caller có thể bị
  một trong số đó thu hẹp sẽ bị từ chối bằng lỗi thử lại được; file không đọc được thì chỉ còn các công cụ cố định. Bộ
  chọn skill và rule bị loại của riêng caller đi cùng mỗi lời gọi (`contextFilter` trong execution envelope), và workspace
  host lọc câu trả lời theo tên, không đọc lại văn bản đã ghép.

Bộ kiểm tra conformance client chính thức được ghim trong `package.json`; `pnpm test:conformance` chạy nó với
`codemcp-upstream` (CI: `vscode-ci`, job `tests`). Lỗi dự kiến duy nhất là các kiểm tra multi round-trip request, liệt kê
trong `scripts/conformance-upstream.mjs`.

## Chưa hỗ trợ

| Không hỗ trợ | Điều xảy ra |
| --- | --- |
| Phiên bản MCP trước `2026-07-28`, HTTP+SSE | Máy chủ được báo là không tương thích; không hạ phiên bản |
| Multi round-trip request (`input_required`), elicitation, sampling, roots | Lời gọi thất bại; không quảng bá gì |
| Progress, tasks, MCP Apps của upstream | Không chuyển tiếp |
| `listChanged` tới client vào | Luôn `false`; client liệt kê lại để thấy thay đổi |
| `runOn: "ui"` | Chẩn đoán `UnsupportedRunOn` |
| Plugin thực thi được | `plugins/<name>.json` là metadata, hiện ở trạng thái tắt, không bao giờ chạy |
| Kiểm tra toàn vẹn package | Lock có `package` đòi đúng đối số `name@version`; `integrity` chỉ được ghi lại |
| Máy chủ upstream trong mạng riêng | Bị từ chối; chỉ loopback được dùng HTTP thường |
| Lưu việc bật tắt máy chủ theo phiên | Giữ trong bộ nhớ, mất sau khi gateway khởi động lại (profile đã chọn thì được lưu) |

## Tắt, quay lại và chuyển đổi

- Đặt `codemcp.capabilities.enabled` thành `false`: gateway không công bố công cụ, resource hay prompt upstream hoặc tổng
  hợp, đóng mọi kết nối upstream, và không đọc `.cm/skills`, `~/.cm/skills` nữa. Công cụ native giữ nguyên. File, quyết
  định trust và secret đã lưu vẫn còn, nên bật lại sẽ khôi phục trạng thái cũ.
- Để tắt ít hơn: tắt một máy chủ cho phiên hiện tại, đặt `enabled: false` hoặc liệt kê trong `disabledServers` của
  `mcp.json`, hoặc thu hồi trust.
- Cài CodeMCP cũ hơn không cần chuyển dữ liệu: nó bỏ qua `mcp.json`, `capabilities*.json` và các thư mục mới. State trust
  riêng và secret chỉ đơn giản là không dùng tới.
- Không có gì được import tự động. **Import** xem trước máy chủ từ `.vscode/mcp.json` và `.mcp.json`, ghi định nghĩa
  CodeMCP không chứa secret và để nguyên file nguồn; máy chủ vẫn cần trust và credential.
- Gỡ bundle đã cài chỉ xóa những file không đổi từ lúc cài.
- Mọi file có `schemaVersion: 1`. Trường hoặc phiên bản lạ là lỗi của file đó, không phải thứ để đoán.

## Sổ rủi ro

| Rủi ro | Mức độ | Giảm thiểu | Còn lại |
| --- | --- | --- | --- |
| Máy chủ stdio đã trust làm được mọi thứ người dùng làm được | Cao | Trust theo digest, hiển thị đúng lệnh, môi trường được xóa sạch, kill cả cây tiến trình | Không phải sandbox |
| Rug pull: máy chủ đổi công cụ hoặc mô tả sau khi được trust | Cao | Phê duyệt, grant theo phiên và ticket gắn với digest định nghĩa, digest schema và generation | Trust bao phủ định nghĩa, không phải mã phía sau; hãy ghim phiên bản |
| Prompt injection qua mô tả, kết quả, rules hoặc prompts | Cao | Gắn nhãn không tin cậy; phê duyệt hiển thị đối số thật; profile chỉ thu hẹp | Model vẫn có thể bị thuyết phục |
| Kết quả không rõ sau timeout hoặc mất kết nối | Trung bình | Báo `unknown`, không bao giờ thử lại | Chủ sở hữu phải kiểm tra hệ thống upstream |
| Credential gửi nhầm máy chủ | Cao | Secret gắn với máy chủ và reference; OAuth gắn với issuer, resource và digest định nghĩa | Máy chủ đã trust nhận credential của chính nó |
| SSRF qua URL máy chủ hoặc OAuth | Cao | Ghim địa chỉ khi kết nối, từ chối dải riêng và metadata, kiểm tra redirect | Cố ý cho phép máy chủ loopback |
| Các caller của một cửa sổ dùng chung kết nối upstream | Trung bình | Mỗi lời gọi được quản trị theo caller; subagent bị từ chối trừ khi lượt chạy nêu tên máy chủ đó | State phía máy chủ dùng chung |
| Phản hồi lớn hoặc độc hại | Trung bình | Giới hạn transport, kết quả, schema, máy chủ và đồng thời | Kết quả quá cỡ bị mất sau khi lời gọi đã có hiệu lực |
| SDK hoặc giao thức thay đổi | Trung bình | Một crate bọc, ghim phiên bản, test với máy chủ giả, conformance ghim | Nâng cấp là việc có chủ đích |
| Máy chủ multi round-trip không hoạt động | Thấp | Liệt kê là lỗi conformance dự kiến | Chưa hỗ trợ cho tới khi triển khai |
