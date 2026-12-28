# Embedded Shell Engine (chuyển từ oh-my-pi)

**Ngôn ngữ:** [English](../../development/shell-engine.md) · **Tiếng Việt**.

CodeMCP có thể chạy lệnh bằng **Bash-compatible engine nhúng** thay vì shell hệ điều hành. Engine là mã Rust được chuyển từ [oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT), nằm trong Cargo workspace. Engine chỉ chạy trong **worker process** riêng (`codemcp-gateway --shell-worker`, crate `codemcp-shell-worker`), **không** chạy trực tiếp trong gateway, extension host hoặc native module. Đây **không phải OS sandbox**: script có quyền của user giống shell native.

## Nguồn và giấy phép

| Thành phần | Chi tiết |
| --- | --- |
| Upstream | `can1357/oh-my-pi`, commit `0a7b644cc724bbedf7273f5e36fa2a56642b037b` |
| License | MIT; giữ nguyên tác giả Mario Zechner (`LICENSE-OMP`), Can Bölük và Stencil Labs, Inc. (`LICENSE`), headers, `crates/shell-engine/NOTICE` (thuật toán pytest/RTK, MIT), `crates/shell-utils/LICENSE` (uutils, GoAWK, jaq, Unicode) |
| Không mang vào | RTK Engine/Proxy mang giấy phép BUSL; các crate agent/model/web/voice/VCS/AST của oh-my-pi |

| CodeMCP crate | Crate upstream | Nội dung |
| --- | --- | --- |
| `codemcp-shell-engine` (`codemcp_shell_engine`) | `crates/shell` | Bash 5.3 VM, session, `execute_shell_streams` |
| `codemcp-shell-utils` (`codemcp_shell_utils`) | `crates/builtins` | Chỉ các feature `util.*` được tuyển chọn |
| `codemcp-shell-vfs`, `-xfs`, `-iso`, `-textdiff` | `crates/{vfs,xfs,iso,diff}` | Hỗ trợ hệ thống file/diff |
| `xutf`, `grep-searcher`, `jaq-core`, `jaq-json`, `jaq-std` | `crates/vendor/*`, xutf 2.4.1 | Patch qua `[patch.crates-io]` |
| `codemcp-shell-worker` | CodeMCP tự viết | Frame protocol và vòng lặp worker |

Được biên dịch nhưng không dùng: `proctree.rs` và `process/` của engine, các backend cây thư mục của `codemcp-shell-iso`, và các điểm vào glob, grep riêng của `codemcp-shell-xfs`. Bộ phân loại phê duyệt của upstream (`approval.rs`) đã bị xóa: không có nhận định nào của engine về một lệnh là đầu vào cho policy của CodeMCP.

## Thay đổi so với upstream

Upstream build với Rust nightly, trong khi CodeMCP dùng **stable cố định** từ `rust-toolchain.toml`:

- `xutf`: thay `core::simd` chỉ có nightly bằng phần triển khai scalar (`crates/shell-xutf/src/psimd.rs`); test crate chạy được stable.
- `CommandExt::setsid` unstable được thay bởi `pre_exec` + `setsid(2)` (`crates/shell-utils/src/host.rs`).
- Chuyển fixture `minimizer/defs/xcodebuild.toml` chứa user directory macOS sang path trung tính để qua release checks.
- Bỏ `const` ở một `const fn` dùng method chỉ const trên compiler mới (`bash/vm/proc.rs`).
- Loại bỏ các lớp Git nội bộ và crate `vcs` của upstream: `git` **luôn là executable bên ngoài** (`crates/shell-engine/src/git/mod.rs`, `tools/mod.rs`).
- Bỏ các utility không được chọn (perl, rsync, tar, watchexec, open, ast-grep) và dependencies. Các tiện ích tùy chọn còn lại (`file` kèm dữ liệu magic, `diff`, `ps`...) vẫn nằm trong `crates/shell-utils` và được bật từng cái trong `crates/shell-engine/Cargo.toml`. `crates/shell-worker/tests/bundled.rs` kiểm tra mỗi feature `util.*` có module của nó và mỗi file nguồn thuộc về một module.
- Các crate port có lint table nới lỏng riêng; `unsafe_code = "deny"` và Clippy `-D warnings` của CodeMCP chỉ áp dụng phần CodeMCP sở hữu.
- Release dùng `panic = "abort"`: nếu utility panic, worker chết; host báo failed run và **không replay**.

Hành vi đã sửa so với upstream (giữ lại khi cập nhật; test nằm trong `crates/shell-worker/tests`):

- Đường dẫn: toán hạng rỗng không chỉ tới gì cả (`shell-utils/src/host.rs`); trên Windows, tên cuối chỉ gồm dấu chấm và khoảng trắng (khác `.` và `..`) cũng vậy. `rm` từ chối `.` và `..` với cả hai loại dấu phân cách, `find` từ chối `-delete` đi cùng `-prune` nếu không có `-depth`, và `ln -f` kiểm tra nguồn trước khi xóa đích.
- `find -delete` giữ lại điểm bắt đầu `.` và từ chối các cách viết khác của `.` và `..`. Phép kiểm tra không đọc được một file là lỗi (mã 1). `-printf` in `?` cho giá trị mà nền tảng không có rồi in tiếp phần còn lại của dòng.
- `find`, `-files0-from` và `xargs` giữ nguyên byte của tên không phải UTF-8 trên Linux và macOS, và báo lỗi với tên như vậy trên Windows. `mv` coi liên kết trỏ tới chỗ không tồn tại là file đang có (`mv -n`) và nêu đúng nguyên nhân khi sao chép thất bại.
- `ln` đọc `VERSION_CONTROL` và `SIMPLE_BACKUP_SUFFIX` từ shell; `cp --parents` bỏ ổ đĩa của nguồn là đường dẫn tuyệt đối; `fd` đọc ngày theo múi giờ của shell; `rm -f` báo lỗi với những gì nó không kiểm tra được.
- `ls` trên Windows hiện mode, inode, chủ sở hữu (`UNKNOWN`) và số block giống `stat`. `ls -LR` liệt kê một thư mục dưới mỗi liên kết trỏ tới nó và chỉ từ chối vòng lặp. `realpath` và `readlink` in dấu `/` trên Windows.
- `cat` từ chối input đồng thời là output của nó; `sed` đóng mọi loại khoảng dòng ở đúng dòng cuối, và khoảng bắt đầu bằng số dòng được mở ở dòng đầu tiên được kiểm tra có số bằng hoặc lớn hơn.
- `sed` và `grep -o` lấy chuỗi khớp dài nhất ở vị trí trái nhất, giống `awk` (`shell-utils/src/longest.rs`). Với mẫu có tham chiếu ngược, cả hai dùng chuỗi khớp đầu tiên khi việc tìm chuỗi dài hơn cần quá nhiều bước.
- `sed`: `first~step` là một địa chỉ và có thể mở đầu hoặc kết thúc một khoảng; `c` không ghi gì cho khoảng còn mở khi input kết thúc; với nhiều file, `$` vẫn được nhận ra khi các file phía sau rỗng, nhưng pipe rỗng thì không được kiểm tra trước.
- `awk`: `print | cmd` khởi động `cmd` ở lần ghi đầu tiên, và `close` hoặc lúc chương trình kết thúc sẽ chờ nó; lệnh kết thúc sớm làm `awk` thoát với mã 141. Chương trình lồng quá sâu so với stack thường được chạy trên thread có stack 512 MiB (chỉ đặt trước, không chiếm dùng), và bị từ chối khi vượt quá 10000 cấp.
- `rg` trình bày `-o`, `--vimgrep`, `--column`, `--max-columns`, `-U` và các dòng ngữ cảnh giống ripgrep 15.2 (`RgSink` trong `shell-utils/src/rg.rs`).
- `grep` khớp được các byte không phải UTF-8 trong mẫu. Trên Windows, shell truyền tham số dưới dạng văn bản, nên mẫu như vậy phải lấy từ `-f`.
- Giá trị viết liền sau tùy chọn ngắn giữ nguyên dấu `=` ở đầu trong mọi tiện ích trừ `rg` và `fd` (`keep_attached_equals` trong `shell-utils/src/host.rs`).
- `sort -n` chỉ so sánh cả dòng dưới dạng số thực khi dòng là khóa duy nhất.
- Trong `awk`, `cmd | getline` ưu tiên cao hơn phép so sánh, `&&` và `||`; các nhánh của `? :` trong `print` không nhận `>`.
- `jq`: `reduce` và `foreach` giữ một biến tích lũy duy nhất (kết quả cuối của mỗi lần cập nhật, `null` khi không có kết quả), `strptime` trả thời gian UTC cho input có offset, còn giờ địa phương và `~` theo `TZ` và `HOME` của shell.
- Phần thân của `>(...)` không bị coi là job mồ côi. Khi script kết thúc, shell chờ các phần này tối đa 5 giây; ở chế độ chạy một lần, phần còn chạy sau đó bị dừng mà không có thông báo.
- Bộ lọc output: lần chạy thất bại không bao giờ bị rút gọn thành rỗng và được trả lại các dòng lỗi mà filter đã bỏ (`minimizer/failure.rs`). `match_output` và `on_empty` chỉ áp dụng khi exit 0, `max_lines` giữ cả phần đầu và phần cuối, `section_header` lặp lại tiêu đề cuối cùng bị cắt. Các def không bỏ tiêu đề hay journal khi các dòng thuộc về nó vẫn còn.
- `$_` được đặt ở chế độ bash. Chương trình do shell chạy nhận đường dẫn của mình trong `_`; tiện ích tích hợp chỉ thấy tên.
- Bộ lọc output (test trong `minimizer_filters.rs`): lần chạy Gradle, pytest, rspec, Cargo, nextest, Go hoặc test JavaScript thất bại giữ lại các dòng nêu nguyên nhân, và chuyển sang giữ phần đầu và phần cuối khi bộ lọc không nhận ra dòng nào. Output thất bại bị rút gọn có dấu ở mọi chỗ bị cắt. Những gì chương trình in ra khi chạy `cargo run`, `cargo bench` hoặc `cargo test -- --nocapture` không bị rút gọn. `cat` trả nguyên file tới 16 KiB; file mã nguồn dài hơn giữ phần đầu và phần cuối thay vì dàn ý.
- `rg`, `fd`, `find` và `grep -r` đi vào cả mount mạng. Trên Windows, chỉ reparse point trỏ tới đường dẫn khác mới được coi là liên kết, nên tệp đồng bộ đám mây và tệp chống trùng lặp vẫn được tìm.
- `rg` đọc các tệp ignore theo quy tắc của ripgrep (`RipgrepRules`, `Admit` trong `crates/shell-xfs`); `fd` giữ quy tắc của upstream, trong đó `.gitignore` có hiệu lực cả ngoài repository.
- `grep` chuyển mẫu có tham chiếu ngược cho PCRE2 và in dấu `/` trong tên tệp trên Windows.
- Các tiện ích tích hợp coi văn bản là UTF-8 khi `LC_ALL`, `LC_CTYPE` và `LANG` đều chưa được đặt (`shell-utils/src/locale.rs`).
- `find` tính `-mtime`, `-mmin` và dạng đi kèm `-daystart` theo đúng các khoảng thời gian của GNU find.
- Trên Windows, script chạy theo đường dẫn tuân theo dòng `#!`: `sh`, `bash` và `zsh` chạy trong engine với tùy chọn ghi trên dòng đó; trình thông dịch khác được chạy tại đúng đường dẫn đã ghi, hoặc được tìm theo tên trên `PATH`. Nếu không có, script không chạy (mã 126, hoặc 127 khi dùng `env`). Tệp không có `#!` chạy như script shell.
- Trên Windows, `PATH` có thể nối bằng `:` hoặc `;`. Dấu `:` đứng sau một chữ cái ổ đĩa đơn lẻ và trước dấu gạch chéo thuộc về ổ đĩa. `$PATH` giữ nguyên nội dung script đã gán; chương trình con nhận danh sách dùng `;` với đường dẫn Windows.
- Trên Windows, `cd`, `pushd` và `CDPATH` nhận `/tmp`, `/usr` và các thư mục khác của Git for Windows, giống toán hạng tệp. Thiết bị null có metadata (thiết bị ký tự, độ dài 0), và `<(...)` rỗng là một tệp rỗng đối với chương trình native.
- `wait` nhớ mã thoát của các job đã thu, nên lần `wait PID` thứ hai trả đúng mã đó. `wait` không tham số quên mọi job trừ job cuối, như bash.
- Phương ngữ zsh: `zparseopts`, `zstyle`, `zformat` và `zregexparse` nạp được mà không cần trình soạn dòng lệnh. `mkdir`, `rm`, `stat` và các tên khác mà module có thể định nghĩa chạy tiện ích đi kèm; `command -v`, `whence` và `which` báo tiện ích đi kèm là builtin. Hàm `TRAPEXIT` và `TRAPxxx` chạy trong shell lồng, subshell và bắt được tín hiệu.
- Mẫu khớp (`bash/pattern/program.rs`): phần lớn mẫu chạy bằng máy trạng thái trong một lượt, nên phần lặp extglob có thể dài bằng cả giá trị và `${x//[class]/r}` tốn thời gian tuyến tính. Mẫu phải dùng bộ khớp của bash theo được 256 nhóm lồng nhau hoặc nối tiếp, mẫu zsh theo được khoảng một nghìn tầng của bộ khớp zsh; vượt quá thì lệnh báo lỗi `too many nested groups`.
- Hủy hoặc hết giờ dừng được cả một phép khớp mẫu bash và một phép mở rộng đường dẫn đang chạy, vốn trước đây là một bước liền (`ControlHandle::watch`). `**` và `*/` lấy loại tệp từ kết quả liệt kê thư mục.
- `${#x}`, `${x:o:l}` và phép đổi hoa thường tính theo byte khi `LC_ALL`, `LC_CTYPE` hoặc `LANG` chỉ một locale không phải UTF-8. Khi không đặt các biến này, chúng tính theo ký tự UTF-8, còn bash tính theo byte. Byte không phải UTF-8 được giữ nguyên.
- Hàm được biên dịch từ chính văn bản của nó, kể cả khi nằm trong `{ }` hoặc `if`. `${x@P}` và `$(< file)` nhận command substitution, và `((a[2]=1))` trên mảng chưa gán không tạo phần tử 0.
- Chỉ số mảng mà phép số học đọc từ một biến không chạy lệnh: với `i='a[$(cmd)]'`, `$((i))` và `[[ $i -eq 1 ]]` báo lỗi "not supported by this engine yet" (mã 1), còn bash chạy `cmd`. Chỉ số viết trực tiếp trong script, `${!i}` và tham chiếu tên (nameref) thì vẫn chạy lệnh.
- `exec TÊN` chạy tiện ích có sẵn như lệnh thường rồi kết thúc shell; builtin như `printf` hoặc shell của chính engine chỉ thay thế khi `PATH` không có chương trình tên đó. Trap `EXIT` không chạy sau khi `exec` thành công.
- Hàm tự gọi lại qua subshell (`f() { (f); }`) kết thúc bằng lỗi lồng nhau sau 500 cấp còn sống. Chuyển hướng tới descriptor bằng hoặc lớn hơn giới hạn tệp mở (65536 khi không đặt giới hạn) báo `Bad file descriptor`.
- Có thể gán `SECONDS`; shell lồng tự đếm thời gian riêng và không thấy các bảng zsh của shell cha.
- Số: toán hạng của `test`, `shift` hoặc `read -n` vượt quá 64 bit không phải là số nguyên. `printf` nhận mọi độ chính xác; trong zsh, trường rộng từ `INT_MAX` trở lên bị từ chối. Phép gán cách cuối mảng zsh hơn 4194304 phần tử báo `subscript too large`, và không có gì đứng sau chỉ số 9223372036854775807 của mảng bash.
- `rm`, `chmod` và `chown` của zsh/files duyệt cây thư mục trong một yêu cầu (`vm/fstree.rs`) với thời gian tuyến tính, và `rm` xóa được liên kết tới thư mục trên Windows. `shift` tốn thời gian tuyến tính (`bash/params.rs`).
- Mẫu zsh lồng tối đa 1000 nhóm hoặc `^` (`bad pattern`). `unset` xóa một phần tử của `aliases`, `galiases`, `saliases`, `functions` và `commands`, và tắt một tùy chọn; `aliases=(...)` thay cả bảng.
- Giống bash 5.3: `declare -p` không bao giờ gán toán hạng thường, `export -p TÊN` có export, một trong `-l`, `-u`, `-c` thay thế các tùy chọn kia và hai tùy chọn cùng lúc triệt tiêu nhau, `set -a` không export phép gán mảng, subshell có đặt trap không còn liệt kê trap `EXIT` kế thừa, `history -p` giữ nguyên văn bản với `:h` khi không có dấu gạch chéo và giữ dấu chấm với `:e`.
- Trên Windows, phần chương trình console ghi ra mà không phải UTF-8 được đọc theo OEM code page của console (`output_decode.rs`), kể cả khi chạy một lần. Pipe giữa các chương trình và file giữ nguyên byte.
- Shell không có terminal: mở `/dev/tty` thất bại ngay. Trên Windows, pipe của `<(...)` và `>(...)` chỉ mở được cho user và SYSTEM (`sys/pipe_access.rs`).
- Output mà host chưa đọc được giữ lại dù host đọc trễ đến đâu; chỉ lệnh hủy mới bỏ nó. Lệnh hủy đến trước khi lần chạy bắt đầu sẽ dừng lần chạy đó.
- Với `-L`, `fd` liệt kê cả liên kết không dẫn tới đâu; `rg -L` và `grep -R` báo lỗi và thoát với mã 2.
- Mẫu trong file ignore và `-g` có giới hạn: 32 cặp ngoặc nhọn lồng nhau, 256 ký tự đại diện và 4096 phần. Dòng vượt giới hạn là mẫu không hợp lệ, không làm engine dừng đột ngột.
- `rg -P` và `grep -P` khớp với stack tăng tới 10 MiB, nên nhóm lặp khớp được dòng dài.
- `tail --pid=$!` chờ được job nền chạy bên trong shell.
- `env`, `xargs`, `find -exec` và các tiện ích khác có chạy chương trình tìm được `tool.cmd` theo tên `tool` nhờ `PATHEXT`.
- Trình thông dịch chỉ được khởi động sẵn cho lần gọi `python` kế tiếp trong một session. `CODEMCP_DISABLE_WARM_PYTHON=1` tắt việc này.
- Trên Linux và macOS, tìm kiếm đệ quy giữ mở số thư mục tối đa bằng một phần tư giới hạn tệp mở.
- Bộ lọc output giữ lại những gì được yêu cầu hoặc mang tính cảnh báo: cảnh báo và xung đột autostash sau khi git commit, pull hoặc push thành công; diffstat của `git log --stat`; output của prettier khi không có `--check`/`--write`, `rails runner`, `docker compose exec`/`run`, `stat` và `ssh -v`; tiến độ truyền tải chỉ bị bỏ khi đứng sau tiêu đề tiến độ. Bản release dừng hẳn khi panic, kể cả trong native module chạy các filter, nên filter không được panic (`minimizer_failures.rs` đưa vào chúng nhiều loại input lẫn lộn).
- Khi một lần chạy đơn bị hủy, mọi thứ do chương trình của nó khởi động đều bị dừng trước khi worker thoát: tiến trình còn chạy một giây sau lệnh hủy bị kill; trên Windows, điều này gồm cả tiến trình detached của chương trình đã kết thúc (trên Linux và macOS, không có gì liên kết một tiến trình có session riêng với tiến trình cha đã kết thúc). Chỉ lệnh `nohup` được giữ lại. Lần chạy tự kết thúc sẽ dừng các job nền, nhưng không dừng tiến trình mà một chương trình đã kết thúc để lại.

## Cập nhật từ upstream

Pin commit mới, diff các crate port với commit cũ, áp dụng lại các thay đổi trên, rồi chạy `cargo test -p codemcp-shell-worker`, `cargo deny check`, `pnpm run verify:notices`. Không theo dõi `upstream main` tự động trong CI.

Unit test của upstream có dấu `#[cfg(any())]` không được build. Những test chỉ cần module của chính nó được chuyển sang `#[cfg(test)]` và chạy bằng `cargo test -p codemcp-shell-engine -p codemcp-shell-xfs -p codemcp-shell-vfs -p codemcp-shell-utils --lib`; các bộ test VM và zsh, `shell/tests`, và những test cần `testkit` hoặc filesystem trong bộ nhớ vẫn bị bỏ ra ngoài. Các script chạy qua worker kiểm tra những phần đó (`crates/shell-worker/tests`).

## Sử dụng

`run_command`, `process_start` và `test_run` nhận `shell`: `auto` (mặc định) chạy engine tích hợp và chỉ khi host thiếu worker binary mới dùng shell của nền tảng, theo thứ tự PowerShell 7, Windows PowerShell 5.1, cmd.exe (Windows) hoặc `/bin/sh`; `embedded` bắt buộc dùng engine và trả `UnsupportedCapability` nếu không có; `native` là shell của nền tảng (`ComSpec`). Approval nêu rõ quy tắc này và lựa chọn là một phần của argument được phê duyệt. Lựa chọn chỉ được thực hiện một lần trước khi chạy; **một lần chạy đã bắt đầu không bao giờ được chạy lại trên engine khác**.

Protocol: host gửi frame đến stdin, đọc frame từ stdout của worker (`crates/shell-worker/src/frame.rs`, `extensions/codemcp/src/workspace/shell-worker.ts`). Frame có nonce ngẫu nhiên và sequence number. stdout/stderr của script là data frame nên script không thể giả lập control frame bằng cách in text tương tự. Byte không phải frame hợp lệ của phiên sẽ kết thúc phiên ở trạng thái unknown. Script đọc `/dev/stdin` có thể tiêu thụ cancel frame; host sẽ kill process tree sau grace period ngắn.

**Utility tích hợp:** awk, basename, cat, chmod (chỉ Linux và macOS), cmp, comm, cp, cut, date, dirname, env, fd, find, fold, grep, head, jq, ln, ls, mkdir, mktemp, mv, nl, paste, readlink, realpath, rg, rm, rmdir, sed, seq, sleep, sort, stat, tac, tail, tee, touch, tr, uname (chỉ Linux và macOS), uniq, wc, which, xargs. Xem feature trong `crates/shell-engine/Cargo.toml`. Lệnh khác được tìm qua `PATH` như chương trình bình thường; `PATH` thông thường của Windows không có `chmod`, `ps` hay `diff`. Trên Windows, `uname` là chương trình có trên `PATH`: với bộ công cụ của Git nó trả lời `MINGW64_NT-…`, giá trị mà các script như `gradlew` kiểm tra.

## Những gì đã kiểm chứng

- Windows x64: worker tests, real VS Code host suites (1.82, Stable, Insiders), binary/host test, release build, VSIX verify.
- Linux x64 trong WSL: worker tests. Các test của worker cũng chạy trên runner CI Linux arm64, macOS arm64 và x64. Chưa kiểm thử Windows arm64, Remote SSH hoặc differential bash suite đầy đủ.
- Kích thước so với trước khi thêm engine: gateway **14,8 → 36,1 MB**, VSIX **15,5 → 24,6 MB**. Worker start và từ chối thiếu handshake trong vài mili giây.
- Số đo tham khảo **một máy Windows x64** release: lệnh đơn giản native khoảng 15 ms, embedded khoảng 80 ms (first call tương ứng 90 và 510 ms); pipe 100 MiB qua `yes | head -c | wc -c` khoảng 0,3 giây; peak working set với pipe 200 MiB khoảng 12 MiB; cancel `sleep` giải quyết khoảng 3,7 giây (grace 1,5 giây + kill/verify).
- Output optimizer với một transcript `cargo test -p codemcp-shell-worker` khoảng 2 KiB: filter cargo giảm ước lượng **525 → 194 token**, giữ toàn bộ dòng `test result:` và những dòng không phải progress.

## Bộ lọc output

Filter là output minimizer của chính engine (`crates/shell-engine/src/minimizer`: filter dựng sẵn cho cargo, git, docker, package manager, linter, test runner... và các def khai báo). Extension gọi nó qua native module (`minimizeOutput`, `crates/native-workspace`) trên output đã kết thúc và đã che secret, nên áp dụng cho **mọi shell** (`native`, `embedded`, PowerShell, `cmd`, `/bin/sh`): nó chỉ đọc văn bản, không chạy gì. Pipe, chain, lệnh không có filter và output có cấu trúc (`--json`, ...) được giữ nguyên; native module cũ hơn extension không có minimizer, chỉ còn ngân sách token. Khi lệnh thất bại, các dòng lỗi mà filter đã bỏ được thêm lại sau phần rút gọn (tối đa 40 dòng, gồm các dòng đầu và cuối); filter không giữ lại gì của một lần chạy thất bại thì không được áp dụng.

Xem provenance tại [nguồn upstream](upstream-sources.md) và `THIRD_PARTY_NOTICES.md`. **Không dùng BUSL RTK engine hoặc proxy**. `outputMode`/`maxOutputTokens` áp dụng cho `run_command`; `process_output` mặc định raw, chỉ tối ưu khi đọc toàn bộ process **đã kết thúc**; `test_failures` áp dụng mode đã nhớ từ `test_run` cho output tail.

## Dọn process trên Linux

External program do engine spawn chạy session riêng, nên signal tới process group của worker có thể **không** đến chúng. Trên WSL Debian, cancel frame dừng worker và hai external `sleep`; kill cứng riêng worker khiến cả hai `sleep` còn chạy. Trên mọi hệ điều hành, host liệt kê những gì worker đã khởi động trước khi gửi cancel frame, vì khi worker đã kết thúc thì không còn gì liên kết tiến trình con với nó; nếu không có danh sách này, kết quả là `unknown` chứ không phải `gone`. `terminateTree` liệt kê descendants trước khi gửi signal và kiểm tra kết thúc từng process (`proctree.ts`). Kịch bản này đạt kết quả `gone`, không còn process sống.

## Vì sao không có setting default cho engine?

Engine là một phần của **argument đã được duyệt**. Một setting ở host âm thầm đổi engine sau khi phê duyệt sẽ làm lệnh thực tế khác với điều đã duyệt, nên engine được chọn theo từng lệnh gọi. Khi không có `shell`, hoặc với `auto`, host chạy engine tích hợp; shell của nền tảng chỉ được dùng trên host không có worker binary, và phần phê duyệt nêu rõ quy tắc này. Muốn quay lại cho một lệnh gọi, truyền `shell: "native"` (và `outputMode: "raw"` nếu cần); bỏ trống `shell` không chọn shell của nền tảng.

## Tương thích command (đo thực tế)

Differential smoke test trên Linux x64 (WSL Debian, `LC_ALL=C`) với **56 script một dòng** kiểm tra syntax Bash (loop, arithmetic, array, function, `case`, `set -e`, subshell exit status, process substitution), pipe, redirect và các utility `cat sort uniq head tail wc grep sed awk cut tr tac paste nl fold comm jq rg find xargs tee cp mv rm mkdir touch ls stat env date basename dirname which test`.

Kết quả stdout/exit status khớp **55/56** với GNU Bash; khác biệt duy nhất là máy host thiếu `rg` (exit 127) trong khi embedded có `rg`. `git` luôn là executable bên ngoài, có thể kiểm tra bằng `type git` và `git --version`. Đây là **smoke corpus**, không phải chứng nhận tương thích hoàn toàn với Bash hoặc GNU flags. Windows có host tests cho syntax/pipe/precedence/`git` nhưng không có Bash reference.

## Persistent session

`run_command` với `shell:"embedded"` và `session:"<name>"` dùng worker sống lâu, duy trì biến, function, cwd và state. Frame hello bật `persistent:true`, sau đó nhận lần lượt các `execute` frame; host queue cell trong `extensions/codemcp/src/workspace/shell-sessions.ts`.

Session khóa theo **caller + workspace activation + root + name**; caller/activation/root khác không dùng chung được. Tối đa **4 session/caller**, kết thúc khi activation hết, idle 15 phút hoặc `resetSession`. Cancel cell thường giữ session; nếu engine không dừng sau 1,5 giây thì đóng session và cuộc gọi sau khởi tạo mới. Approval hiển thị tên session. Giới hạn: API session gộp stdout/stderr thành một stream text (không bảo toàn byte nhị phân), `process_start`/`test_run` không nhận session.
