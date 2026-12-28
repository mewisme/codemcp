# Embedded shell engine (ported from oh-my-pi)

**Language:** English · [Tiếng Việt](../vi/development/shell-engine.md).

CodeMCP can run a command with an embedded Bash-compatible engine and in-process utilities instead of the platform
shell. The engine is Rust code ported from [oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT) and lives in CodeMCP's
own workspace crates. It runs only inside the isolated worker process (`codemcp-gateway --shell-worker`, crate
`codemcp-shell-worker`), never in the gateway, the extension host or the native module. It is not an OS sandbox: a
script has the rights of the user, exactly like a native command.

## Source and licence

| | |
| --- | --- |
| Upstream | `can1357/oh-my-pi`, commit `0a7b644cc724bbedf7273f5e36fa2a56642b037b` |
| Licence | MIT; copyright holders as in the upstream licence files: Mario Zechner (`LICENSE-OMP`), Can Bölük and Stencil Labs, Inc. (`LICENSE`). Per-file headers, `crates/shell-engine/NOTICE` (RTK pytest algorithm, MIT) and `crates/shell-utils/LICENSE` (uutils, GoAWK, jaq, Unicode data) are kept unchanged. |
| Not included | RTK Engine/Proxy (BUSL) code; oh-my-pi's agent, model, web, voice, VCS and AST crates. |

| CodeMCP crate | Upstream crate | Notes |
| --- | --- | --- |
| `codemcp-shell-engine` (`codemcp_shell_engine`) | `crates/shell` | Bash 5.3 VM, sessions, `execute_shell_streams` |
| `codemcp-shell-utils` (`codemcp_shell_utils`) | `crates/builtins` | curated `util.*` features only (see `crates/shell-engine/Cargo.toml`) |
| `codemcp-shell-vfs`, `-xfs`, `-iso`, `-textdiff` | `crates/{vfs,xfs,iso,diff}` | |
| `xutf`, `grep-searcher`, `jaq-core`, `jaq-json`, `jaq-std` | `crates/vendor/*`, xutf 2.4.1 | patched in via `[patch.crates-io]` because other crates depend on them by name |
| `codemcp-shell-worker` | CodeMCP code | frame protocol, worker loop |

## Changes against upstream

Upstream builds with a nightly compiler; CodeMCP builds with the pinned stable (see `rust-toolchain.toml`).

- `xutf`: the nightly-only `core::simd` is replaced by a scalar stand-in (`crates/shell-xutf/src/psimd.rs`); the crate's own test suite passes on stable.
- `CommandExt::setsid` (unstable) is replaced by `pre_exec` + `setsid(2)` (`crates/shell-utils/src/host.rs`), the same call std makes.
- A fixture path in `minimizer/defs/xcodebuild.toml` that the release gate flags as a macOS user directory is rewritten to a neutral one.
- One `const fn` that called a method only const on newer compilers is no longer `const` (`bash/vm/proc.rs`).
- oh-my-pi's in-process `git` layers and its `vcs` crate are removed: `git` is always the external executable (`crates/shell-engine/src/git/mod.rs`, `tools/mod.rs`).
- Utilities not curated for CodeMCP (perl, rsync, tar, watchexec, open, ast-grep) and their dependencies are removed. Remaining optional utilities are enabled one by one in `crates/shell-engine/Cargo.toml`.
- Package names, dependency specs and lints: the ported crates carry their own relaxed lint tables (CodeMCP's `unsafe_code = "deny"` and clippy `-D warnings` apply to CodeMCP-owned crates only).
- Release builds use CodeMCP's `panic = "abort"`: a panic inside a utility ends the worker, which the host reports as a failed run (never replayed).

Behaviour corrected against upstream (keep these when updating; tests in `crates/shell-worker/tests`):

- Path operands: an empty operand names nothing (`shell-utils/src/host.rs`), and on Windows so does a last name of only dots
  and spaces other than `.` and `..`. `rm` refuses `.` and `..` with either separator, `find` refuses `-delete` with `-prune`
  unless `-depth` is given.
- Replacing and removing: `ln -f`, `-i` and `-n` make the new link under a name of its own and rename it over the
  destination, which stays when anything fails. `mv` never replaces a file with a directory, and renames a file or directory
  whose name changes only in case. `cp -a` and `cp -d` report a link they cannot copy. `rm --one-file-system` works.
- Symbolic links on Windows (`shell-vfs/src/native/windows.rs`): `ln -s` chooses between a file and a directory link by
  reading a relative target from the link's directory; `/` in a target is stored as `\`, which Windows needs to follow it,
  and a relative target is read back with `/`; removing a file also removes a link to a directory.
- `xargs`, `find -exec ... +` and `fd -X` size a Windows command line as it is quoted, and use the 8191 characters of
  `cmd.exe` for a batch file.
- `touch -d` reads dates as `date -d` does; `%N` with a width in `date` keeps the first digits; `ls` hides names that start
  with a dot on every platform and nothing else.
- `cat` refuses an input that is also its output; `sed` closes every kind of range on its last line, and a
  range that starts at a line number starts on the first line checked at or after it.
- `sed` and `grep -o` take the longest match at the leftmost position, as `awk` does (`shell-utils/src/longest.rs`). A
  pattern with back-references falls back to the first match when the search for a longer one takes too many steps.
- `sort -n` compares whole lines as floating point numbers only when the line is the only key.
- In `awk`, `cmd | getline` binds tighter than comparison, `&&` and `||`; the branches of `? :` in `print` leave out `>`.
- `jq`: `reduce` and `foreach` keep one accumulator (the last output of an update, `null` without one), `strptime` gives an
  input with an offset in UTC, and local times and `~` follow the shell's `TZ` and `HOME`.
- The body of `>(...)` is not an orphaned job. At the end of a script the shell waits up to 5 seconds for such bodies; in a
  one-shot run a body still running after that is ended without a message.
- Output filters: a failed run is never condensed to nothing and gets back the error lines its filter dropped
  (`minimizer/failure.rs`). `match_output` and `on_empty` apply to exit 0 only, `max_lines` keeps the head and the tail, and
  `section_header` repeats the last header a cut removed. Definitions do not drop a header or a journal whose lines stay.
- `$_` is set in bash mode. Programs started by the shell get their path in `_`; bundled utilities see their bare name.
- Output filters (tests in `minimizer_filters.rs`): a failed Gradle, pytest, rspec, Cargo, nextest, Go or JavaScript test run
  keeps the lines that name its cause, and falls back to its head and tail when a filter recognizes none. A shortened failure
  marks every gap. What a program prints under `cargo run`, `cargo bench` or `cargo test -- --nocapture` is not condensed.
  `cat` returns a file whole up to 16 KiB; a longer source file keeps its head and tail instead of an outline.
- `rg`, `fd`, `find` and `grep -r` descend into network mounts. On Windows only reparse points that name another path
  count as links, so cloud-synced and deduplicated files are searched.
- `rg` reads ignore files by ripgrep's rules (`RipgrepRules`, `Admit` in `crates/shell-xfs`); `fd` keeps upstream's, where
  `.gitignore` also applies outside a repository.
- `grep` hands patterns with back-references to PCRE2, and prints `/` in names on Windows.
- Text is UTF-8 for the bundled utilities when `LC_ALL`, `LC_CTYPE` and `LANG` are unset (`shell-utils/src/locale.rs`).
- `find` measures `-mtime`, `-mmin` and their `-daystart` forms in GNU find's windows.
- Scripts started by path on Windows follow their `#!` line: `sh`, `bash` and `zsh` run in the engine with the options of the
  line, another interpreter where the line says or by its name on `PATH`. Without it the script does not run (126, or 127
  after `env`). A file without `#!` runs as a shell script.
- `PATH` on Windows may be extended with `:` or `;`. A `:` after a single drive letter and before a slash belongs to the
  drive. `$PATH` keeps the text the script assigned; programs get the list with `;` and Windows paths.
- `cd`, `pushd` and `CDPATH` on Windows take `/tmp`, `/usr` and the other Git for Windows directories, as file operands do.
  The null device has metadata (a character device of length 0), and an empty `<(...)` is an empty file to native programs.
- `wait` remembers the status of the jobs it collected, so a second `wait PID` answers with it. `wait` without operands
  forgets all but the last job, as bash does.
- zsh dialect: `zparseopts`, `zstyle`, `zformat` and `zregexparse` load without the line editor. `mkdir`, `rm`, `stat` and the
  other names a module could define run the bundled utility, and `command -v`, `whence` and `which` report bundled utilities
  as builtins. `TRAPEXIT` and `TRAPxxx` functions run in nested shells and subshells and catch signals.
- Patterns (`bash/pattern/program.rs`): most patterns run as a state machine in one pass, so an extglob repeat may be as long
  as the value and `${x//[class]/r}` takes linear time. A pattern left to bash's matcher follows 256 nested or successive
  groups, a zsh one about a thousand levels of its matcher; beyond that the command fails with `too many nested groups`.
- A cancel or timeout ends a running bash pattern match and a pathname expansion, which used to be single steps
  (`ControlHandle::watch`). `**` and `*/` take the type of a file from the directory listing.
- `${#x}`, `${x:o:l}` and case changes count bytes when `LC_ALL`, `LC_CTYPE` or `LANG` names a locale that is not UTF-8.
  Without these variables they count UTF-8 characters, where bash counts bytes. Bytes that are not UTF-8 stay as they are.
- A function is compiled from its own text, also inside `{ }` or `if`. `${x@P}` and `$(< file)` accept command
  substitutions, and `((a[2]=1))` on an unset array makes no element 0.
- A cancelled one-shot run ends everything its programs started before the worker exits: what still runs one second after the
  cancel is killed, on Windows also a detached process of a program that has finished (on Linux and macOS nothing links a
  process in a session of its own to a parent that has ended). Only `nohup` commands are left. A run that ends
  by itself ends its background jobs, but not what a finished program left running.

## Updating from upstream

Pin a new upstream commit, diff the listed crates against the previous pin, re-apply the changes above, then run the
workspace gates (`cargo test -p codemcp-shell-worker`, `cargo deny check`, `pnpm run verify:notices`). Never track
upstream `main` in CI.

## Using it

`run_command`, `process_start` and `test_run` take `shell`: `auto` (default) runs the bundled engine and, only on a host
without the worker binary, the platform shells in the order PowerShell 7, Windows PowerShell 5.1, cmd.exe (Windows) or
`/bin/sh`; `embedded` demands the engine and answers `UnsupportedCapability` without it; `native` is the platform shell
(`ComSpec`). The approval prompt names the rule and the choice is part of the approved arguments. The choice is made once,
before the run starts; a run that started is never repeated on the other engine.

Protocol: the host writes frames to the worker's stdin and reads frames from its stdout (`crates/shell-worker/src/frame.rs`,
`extensions/codemcp/src/workspace/shell-worker.ts`). Every frame carries the run's random nonce and a sequence number;
script stdout and stderr travel as data frames, so a script that prints something that looks like a frame only produces
output. Bytes that are not a valid frame of the run end it as unknown. A script that reads its own stdin (`/dev/stdin`) can
consume the cancel frame; the host then terminates the process tree after a short grace period.

Utilities compiled in (see the feature list in `crates/shell-engine/Cargo.toml`): awk, basename, cat, chmod, cmp, comm,
cp, cut, date, dirname, env, fd, find, fold, grep, head, jq, ln, ls, mkdir, mktemp, mv, nl, paste, rg, rm, sed, sleep,
sort, stat, tac, tail, tee, touch, tr, uniq, wc, which, xargs. Everything else is looked up on `PATH` as an ordinary program.

## Verified so far

Windows x64 (worker tests, the real VS Code host suite on Stable, Insiders and 1.82.0, host tests against the real binary, release build, VSIX verification) and Linux x64 under
WSL (worker tests). macOS, Windows arm64, Linux arm64 and Remote SSH have not been run. Release build size against the
build before the engine: gateway 14.8 MB to 36.1 MB, VSIX 15.5 MB to 24.6 MB. The worker starts and rejects a missing
handshake in a few milliseconds. The engine's own differential suite against bash is not run in CodeMCP.

Measured on one Windows x64 machine (release gateway, one run each, indicative only): a trivial command takes about
15 ms on the native shell and about 80 ms on the embedded worker (first call 90 ms and 510 ms); 100 MiB through
`yes | head -c | wc -c` takes 0.3 s; the worker's peak working set during a 200 MiB pipe was 12 MiB; cancelling a
running `sleep` settles in about 3.7 s (1.5 s grace for the engine plus tree termination and verification).

Output optimizer, one real `cargo test -p codemcp-shell-worker` transcript (about 2 KB, whitespace-padded to reach
the 2 KiB threshold): estimated 525 to 194 tokens with the `cargo` filter; the `test result:` lines and every
non-progress line were kept.

## Output filters

The optimizer's filters are the engine's own output minimizer (`crates/shell-engine/src/minimizer`: built-in filters for
cargo, git, docker, package managers, linters, test runners and more, plus the declarative defs). The extension calls it
through the native module (`minimizeOutput`, `crates/native-workspace`) on the finished, secret-masked output of a run, so
it serves every shell (`native`, `embedded`, PowerShell, `cmd`, `/bin/sh`): it reads text only and never runs anything.
Pipes, chains, commands without a filter and structured output (`--json`, ...) are passed through; a native module older
than the extension has no minimizer and only the token budget applies. When the run failed, error lines the filter left out
follow the condensed text (at most 40, the first and the last); a filter that keeps nothing of a failed run is not applied.
Provenance and licence texts are listed in `docs/development/upstream-sources.md` and `THIRD_PARTY_NOTICES.md`; the BUSL-licensed RTK engine and proxy are not used.
`outputMode`/`maxOutputTokens` apply to `run_command`, to `process_output` (default raw; only a finished process read whole
is condensed) and, remembered from `test_run`, to the output tail of `test_failures`.

## Process cleanup on Linux

Externals the engine starts run in their own session, so a signal to the worker's process group does not reach them.
Checked under WSL Debian: a cancel frame ends the worker and both external `sleep` processes; a hard kill of the worker alone
left both running. The host lists what the worker started before it sends the cancel frame, on every system, because
nothing links a process to a worker that has ended; without that list the outcome is `unknown`, not `gone`. `terminateTree` lists a POSIX process's descendants before it signals the group and signals
and probes them too (`proctree.ts`); the same scenario then ends with outcome `gone` and no survivors.

## Why there is no settings default

The engine is part of the approved arguments. A host-side setting that silently turned `native` into `embedded` after
approval would run something other than what was approved, so the choice stays an explicit argument of each call and `auto`
is resolved to `native` before approval. Rolling back means not passing `shell: "embedded"` (and `outputMode: "raw"`).

## Command compatibility (measured)

Differential smoke run on Linux x64 (WSL Debian, `LC_ALL=C`): 56 one-line scripts covering shell syntax (loops,
arithmetic, arrays, functions, `case`, `set -e`, subshell status, process substitution), pipelines, redirects and the
curated utilities (`cat sort uniq head tail wc grep sed awk cut tr tac paste nl fold comm jq rg find xargs tee cp mv rm
mkdir touch ls stat env date basename dirname which test`) were run under GNU bash and in the embedded worker. stdout and
exit status were identical for 55 of 56; the exception is `rg`, which this bash host does not have (127) while the
embedded engine provides it. `git` resolves as the external executable (`type git`, `git --version`). This is a smoke
corpus, not a conformance suite: flags outside it are untested, and no claim of full bash or GNU compatibility is made.
Windows was exercised with the host tests (syntax, pipelines, `sort | uniq`, `yes | head`, `git`, precedence) but without a
reference bash.

## Persistent sessions

`run_command` with `shell: "embedded"` and `session: "<name>"` runs in a long-lived worker that keeps one bash session.
The worker is started in persistent mode by the hello frame (`persistent: true`) and then serves any number of
`execute` frames, one at a time; the host queues cells of a session (`extensions/codemcp/src/workspace/shell-sessions.ts`).
A session is keyed by caller, workspace activation, root and name, so another caller, activation or root never reaches it;
at most four per caller; it ends with the activation, after 15 idle minutes, or on `resetSession`. A cancelled cell keeps the
session; a cell the engine does not stop within 1.5 s closes it and the next call starts fresh. The approval prompt names the
session. Limits: the engine's session API merges stdout and stderr into one text stream (no raw byte separation, binary output
is not byte-exact), and `process_start`/`test_run` do not take a session.
