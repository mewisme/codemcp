# Vietnamese glossary and writing rules

Applies to every Vietnamese string CodeMCP ships: `extensions/codemcp/l10n/vi.json`, `extensions/codemcp/package.nls.vi.json` and `crates/gateway/locales/vi.toml`. The readers are Vietnamese developers. English is the source and the default.

## Terms kept in English

Write these in English, with the capitalisation their position in the sentence calls for. In the plural, keep the singular form (`các agent`, not `các agents`).

| English | Write | Do not write |
|---|---|---|
| workspace | workspace | không gian làm việc, vùng làm việc |
| endpoint | endpoint | điểm cuối |
| profile (access, model, browser) | profile | hồ sơ |
| token, Bearer token | token, Bearer token | mã thông báo, mã truy cập |
| agent | agent | tác nhân, tác tử |
| Subagent, subagent | Subagent (the feature and its page), subagent (one of them) | tác nhân con, agent con |
| editor | editor | trình soạn thảo, trình chỉnh sửa |
| runtime | runtime | môi trường chạy, môi trường thực thi |
| API key | API key | khóa API |
| Capabilities, capability | Capabilities (the feature and its page), capability (one of them) | khả năng |
| server | server, server MCP | máy chủ |

Also keep product, service and protocol names as they are: CodeMCP, VS Code, ChatGPT, Gemini, OpenAI, Anthropic, Telegram, Camoufox, MCP, OAuth, Cloudflare Named Tunnel, Cloudflare Quick Tunnel, OpenAI Secure MCP Tunnel. `gateway`, `backend`, `tunnel` and `client` stay in English too (`tạo client`, not `tạo ứng dụng khách`).

## Vietnamese terms

| English | Vietnamese |
|---|---|
| approval, approve | phê duyệt |
| consent (OAuth) | chấp thuận |
| permission | quyền |
| requested permissions | Quyền yêu cầu |
| effective permissions | Quyền có hiệu lực |
| Ask for Approval (permission mode) | Yêu cầu phê duyệt |
| deny | từ chối |
| revoke | thu hồi |
| trust | tin cậy |
| skill | kỹ năng |
| caller | bên gọi |
| run (of a subagent) | lượt chạy |
| task (given to a subagent) | tác vụ |
| tool, tool call | công cụ, lệnh gọi công cụ |
| secret | bí mật |
| draft | bản nháp |
| retry | thử lại |
| delete, remove | xóa; gỡ (when the object itself is kept) |
| sign in, sign out | đăng nhập, đăng xuất |
| settings | cài đặt |

## Writing rules

- Translate the meaning of one screen at a time. Read the whole flow in Vietnamese. Never replace words across a file by search.
- Buttons and commands start with a concrete verb and name the object: `Tạo token`, `Xóa profile`, `Mở cài đặt xác thực`.
- Descriptions are short, natural sentences. Keep every condition, consequence and permission scope of the English text.
- When something is blocked, say what is wrong and what to do: `OAuth chưa chạy. Bật OAuth để tạo client.`
- Say what the state is: `Không có tác vụ đang chạy`, not a literal rendering of "Nothing is running".
- Use one spelling: `xóa`, `khóa`, `hủy` (not `xoá`, `khoá`, `huỷ`).
- Keep `{placeholders}`, user-given names, error codes, commands, paths, setting ids, button names quoted from another product and raw logs exactly as they are.
- A string that quotes a command or setting must use the title that command or setting actually has in `package.nls.vi.json`.
- Rust and gateway diagnostics, MCP results, logs and provider content stay in English.

## Checks

- `node scripts/check-l10n.mjs`: every English key has a Vietnamese one, with the same placeholders and plural forms, in the catalog and in the manifest strings.
- `pnpm exec vitest run extensions/codemcp/test/l10n.test.ts`: runs the check above and rejects the forms in the "Do not write" column.
