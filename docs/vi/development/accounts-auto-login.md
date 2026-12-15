# Đăng nhập tự động của account

**Ngôn ngữ:** [English](../../development/accounts-auto-login.md) · **Tiếng Việt**.

Account (`chatgpt-web`, `claude-web`, `gemini-web`) thường do bạn tự đăng nhập trong cửa sổ hiển thị (**Sign in**). Gateway còn có một thao tác owner-only
để đăng nhập account mà không cần bạn, cho provider đã được rà soát. Trang này là hợp đồng giữa gateway và extension. **Hiện chưa provider nào được rà soát**, nên
`accounts.autoLogin` từ chối mọi account; phần máy móc đã có, được kiểm thử với provider giả có kịch bản và sẵn sàng khi một provider có form thông tin đăng nhập
được phép điền.

## Vì sao cả ba đều không được cung cấp

`accounts.list` hiển thị mỗi account `autoLogin: {supported: false, reason}`. Lý do là giới hạn của từng provider, không phải thiếu sót triển khai:

| Account | Vì sao CodeMCP không tự động hóa |
| --- | --- |
| `chatgpt-web` | đăng nhập được bảo vệ bằng challenge xác minh người dùng cùng yêu cầu second factor hoặc passkey, và điều khoản của account không cho phép truy cập tự động |
| `claude-web` | Claude đăng nhập bằng liên kết hoặc mã gửi qua email, hoặc tài khoản Google: không có form thông tin đăng nhập mà CodeMCP được phép điền |
| `gemini-web` | tài khoản Google chặn đăng nhập từ trình duyệt tự động và có thể yêu cầu second factor hoặc passkey bất cứ lúc nào |

Điều khoản của provider và các cổng thao tác của người dùng (`unattendedGrade`, xác nhận của managed backend) không bao giờ bị tính năng này vượt qua: trình duyệt gõ
được không làm cho việc dùng tự động trở thành được phép.

## Hợp đồng

Mọi request đều owner-only (cửa sổ của editor), không bao giờ là MCP tool.

### `accounts.autoLogin` (editor → gateway)

Request `{provider}`. Extension chỉ gửi cho account mà người dùng đã bật đăng nhập tự động.

Reply: account như `accounts.list` mô tả, cộng thêm `autoLogin`:

| `autoLogin.state` | Ý nghĩa |
| --- | --- |
| `signed_in` | form đã được điền và script đăng nhập chỉ-đọc của site xác nhận trang đã đăng nhập (`status: connected_verified`) |
| `needs_user_action` với `action` = `mfa`, `passkey`, `captcha`, `challenge`, `credentials_rejected` hoặc `unrecognized_page` | cần người dùng tiếp tục bằng **Sign in**; `lastErrorCode` của account là `needs_user_action:<action>` |

Lỗi: `UnsupportedCapability` kèm lý do khi account chưa có flow được rà soát, Camoufox không phải browser backend, đang có tab đăng nhập mở, đọc trang để xác minh đang
tắt, hoặc thông tin đăng nhập không có/bị từ chối.

### `accounts.credentials.get` (gateway → cửa sổ đã yêu cầu)

Request `{provider}`. Reply một trong:

```json
{"status": "provided", "username": "…", "password": "…"}
{"status": "unavailable"}
{"status": "declined"}
```

Extension trả lời từ VS Code SecretStorage: `unavailable` khi chưa lưu gì hoặc tính năng tắt cho account đó, `declined` khi người dùng từ chối lần dùng này. Gateway hỏi
mỗi lần dùng và không giữ lại gì.

## Quy tắc gateway tuân thủ

- **Thông tin đăng nhập chỉ sống trong một lần dùng.** Chúng đến từ cửa sổ, được gõ bằng input event thật vào form của provider và bị xóa (ghi đè) khi flow kết thúc.
  Chúng không bao giờ nằm trong script, tham số, payload MCP, tin nhắn model, trace, log, thông báo lỗi, `accounts.json`, setting hay reply. `Credentials` và `Secret` in ra là `Secret(..)`.
- **Camoufox, profile riêng của account.** Chạy trong profile `managed-agent` bền vững của account và theo ưu tiên cửa sổ của profile, nên có thể chạy nền. Khi Camoufox không
  phải browser backend thì từ chối; không khởi động gì khác.
- **Không bao giờ vượt qua con người.** Second factor, passkey, CAPTCHA hay challenge khác, thông tin bị từ chối và trang không nhận ra đều kết thúc lần thử bằng
  `needs_user_action` và đóng trình duyệt. Không giải, không thử lại với dữ liệu khác, không lách.
- **Xác minh là xác minh thủ công.** Form "chạy được" chỉ được tính khi script đăng nhập của site adapter xác nhận.

## Thêm một provider

Rà soát điều khoản và các trang đăng nhập của provider, viết một `FormFlow` (selector của các bước và dấu hiệu của trang challenge; xem
`crates/gateway/src/accounts/auto.rs`), đăng ký bằng `Accounts::register_login_flow` và sửa `unsupported_reason`. Flow chỉ là dữ liệu: nó không truy cập gì ngoài trang và
thông tin đăng nhập của lần dùng này.

## Kiểm thử

`crates/gateway/tests/accounts_auto_login.rs` chạy gateway thật và Camoufox thật với provider giả có kịch bản cùng cửa sổ giả trả lời `accounts.credentials.get`: thành công, second factor,
CAPTCHA, mật khẩu bị từ chối, thông tin thiếu hoặc bị từ chối, không có thông tin đăng nhập trong bất kỳ file nào gateway ghi, và không mở trình duyệt cho request bị từ chối. Provider giả chứng minh phần máy móc; không chứng minh
gì về provider thật.
