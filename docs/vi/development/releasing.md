# Phát hành CodeMCP cho VS Code

**Ngôn ngữ:** [English](../../development/releasing.md) · **Tiếng Việt**.

Extension CodeMCP cho Microsoft Visual Studio Code dùng một ID: `mewisme.codemcp`. Nhánh mặc định có lịch sử Git **độc lập** với sản phẩm đã ngừng ở nhánh `legacy`. **Không tạo tag `-legacy` và không sửa nhánh `legacy` để phát hành extension.**

Extension đã có trang phát hành trên [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp) và [Open VSX](https://open-vsx.org/extension/mewisme/codemcp).

## Quy tắc version và tag

| Thành phần | Ví dụ |
| --- | --- |
| Git tag và GitHub Release | `v1.0.0` |
| Extension, Rust, TypeScript | `1.0.0` |
| Extension ID | `mewisme.codemcp` |
| Workflow | `.github/workflows/release.yml` |

Tag là version thêm tiền tố `v`. Tag đuôi `-legacy` thuộc sản phẩm đã ngừng. Pre-release công khai là một khái niệm khác và chưa có auto-prerelease.

## Workflow

`.github/workflows/release.yml` xây và phát hành trên cả **Microsoft Marketplace**, **Open VSX** và tạo **GitHub Release**. Chỉ chạy khi push tag `vX.Y.Z`. Preflight từ chối nếu:

- Commit gắn tag không nằm trên lịch sử nhánh mặc định;
- Các component không đồng bộ version;
- Release notes chưa bỏ trạng thái unreleased;
- Không có run `ci` nào của đúng commit pass job `Release gate` (hoặc ancestor green gần nhất chỉ khác file CI bỏ qua như `CHANGELOG.md`, community files, issue templates, `CODEOWNERS`);
- Các blocker còn lại chưa được owner sign-off. **CI green không tự miễn trừ blocker.**

Workflow build và smoke-test `win32-x64`, `linux-x64`, `linux-arm64` trên OS runner riêng. Lint/typecheck/test suites không chạy lặp lại trong release vì preflight yêu cầu job `Release gate` của `ci` đã pass; các job macOS không nằm trong đó. Sau đó tổng hợp artifact, kiểm tra VSIX/release set, tạo `SHA256SUMS.txt`, `SBOM.cdx.json`, `release-manifest.json`, `RELEASE_NOTES.md`.

**GitHub Environment `marketplace-production` phải được bảo vệ** bằng reviewer và environment variable `CODEMCP_RELEASE_ENABLED=true`; thiếu điều kiện sẽ không publish.

Hai job `publish-microsoft` và `publish-open-vsx` gửi **cùng các file VSIX đã xác minh**, mỗi registry một job; mỗi job cần một lần phê duyệt của environment. Chỉ khi **cả hai** thành công mới tạo GitHub Release chứa ba VSIX đó, checksum, SBOM và manifest. Nếu một registry thất bại, workflow fail và không giả vờ tạo release hoàn tất. Publish đa registry không phải giao dịch nguyên tử, nên có thể chỉ thành công một nơi; khi đó [chạy lại job bị lỗi](#phục-hồi-khi-release-lỗi).

`darwin-arm64` và `darwin-x64` theo sau, mỗi bản độc lập: `package-darwin-*` build và smoke-test khi có runner macOS, rồi `publish-darwin-*` (sau khi GitHub Release đã có, cần phê duyệt environment riêng) publish lên cả hai registry và thêm vào release, viết lại `SHA256SUMS.txt`, `SBOM.cdx.json`, `release-manifest.json`. Job macOS không được GitHub cấp runner thì chạy lại bằng **Re-run failed jobs**.

## Publish: cả hai store dùng OIDC

Publisher Microsoft `mewisme` có policy **Trusted Publishing** cho repository `mewisme/codemcp`, workflow `release.yml`, environment `marketplace-production`. GitHub environment `marketplace-production` có reviewer bắt buộc, chỉ deploy tag `v*.*.*` và giữ biến `CODEMCP_RELEASE_ENABLED=true`.

Trong Open VSX **Settings → Trusted Publishers**, đăng ký repository `mewisme/codemcp`, workflow `release.yml`, GitHub Environment `marketplace-production`. Namespace đã xác minh phải sở hữu extension; với private repo có thể cần `OVSX_REGISTRATION_CODE` tạm ở lần trusted exchange đầu.

- Microsoft: `pnpm exec vsce publish --oidc --packagePath <prebuilt VSIX>` (mỗi target một lần).
- Open VSX: `ovsx publish <prebuilt VSIX> --trusted-publishing` (mỗi target một lần).

GitHub Actions job cần `permissions: id-token: write`. **Cả hai** trusted publisher policy phải trỏ đúng `release.yml` và environment `marketplace-production`. Workflow tự xác thực OIDC, **không** tự tạo/dán token OIDC.

Đối với bản mới, đồng bộ version, hoàn thiện changelog, commit/push và xác nhận CI trước khi tag:

```powershell
pnpm versions:set 1.0.0
pnpm versions:check
git tag -a v1.0.0 -m "Release v1.0.0"
git push origin v1.0.0
```

`versions:set` sửa file: **phải commit thay đổi và chờ CI green trước khi tạo tag**. Đây là ví dụ quy trình, không phải yêu cầu phát hành ngay.

## Phục hồi khi release lỗi

- Không xóa/dời tag nếu **bất kỳ registry hoặc GitHub Release** đã có version đó. Chỉ khi run thất bại trước upload đầu tiên và xác minh **mọi** registry/GitHub Releases trống mới cân nhắc tạo lại tag trên commit đã sửa.
- Không chạy lại publish bằng cách dời tag đã phát hành; không ghi đè VSIX khác byte dưới cùng version.
- Nếu một registry lỗi, hoặc dừng giữa hai target, dùng **Re-run failed jobs** trên chính lần chạy workflow đó (trong 60 ngày, khi artifact `release-bundle` còn). Job của registry đã thành công không chạy lại. Job bị lỗi tải về những gì registry đã có, so SHA-256 với `SHA256SUMS.txt`, rồi chỉ upload các target còn thiếu. GitHub Release được tạo khi cả hai registry đã đủ.
- Job dừng mà không upload khi registry có byte khác dưới cùng version, hoặc không trả lời rõ ràng. Nếu byte khác nhau, phát hành patch version mới.
- Registry có thể còn đang kiểm tra file đã nhận. Khi đó file trông như còn thiếu và lần upload lỗi vì version đã tồn tại. Đợi registry hiển thị version rồi chạy lại job bị lỗi.
- Để xem registry còn thiếu gì, không cần credential và không publish: đặt `SHA256SUMS.txt` của release vào một thư mục rồi chạy `node scripts/published-vsix.mjs microsoft <thư mục>` hoặc `node scripts/published-vsix.mjs open-vsx <thư mục>`.
- Không dùng `--skip-duplicate`: bỏ qua version đã có mà không kiểm tra byte có thể che giấu sai khác.
- Nếu cần sửa release đã công khai, phát hành **patch version mới** với tag mới.

## Kiểm tra local (không publish)

```powershell
pnpm install --frozen-lockfile
pnpm versions:check
pnpm build
pnpm package
pnpm verify:vsix
node scripts/verify-release-set.mjs dist-vsix win32-x64
```

`verify-release-set` không kèm target đòi đủ VSIX của cả năm target. Ví dụ Windows-only chỉ để kiểm tra local, không tương đương approval publish. Test Linux và macOS chỉ chạy trên GitHub CI; không dựa vào WSL local. Cần đảm bảo changelog hiện tại đã được đánh dấu release trước khi tag.

`release.yml` chỉ trigger bởi tag. Validate bằng lệnh local và branch CI.

## Liên kết tham khảo

- [Microsoft Trusted Publishing](https://code.visualstudio.com/api/working-with-extensions/publishing-extension)
- [Microsoft publisher management](https://marketplace.visualstudio.com/manage)
- [Open VSX](https://open-vsx.org), [ovsx CLI](https://github.com/eclipse-openvsx/openvsx/blob/main/cli/README.md)
- [GitHub Environment protection](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
