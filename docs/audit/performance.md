# Performance against the audit baseline

Measured with the opt-in benchmark `extensions/codemcp/test/bench.test.ts` (`CODEMCP_BENCH=1`, files via
`CODEMCP_BENCH_FILES`) on one Windows 11 x64 machine (20 logical CPUs), Node v26 for the benchmark process, debug-profile native
module, warm file cache, a fake editor in place of VS Code. The numbers cover tool logic, native code and file system access,
not editor providers or remote latency. p50 of 10-50 runs after one warm-up; variance between runs of the same command was
below 10% except where noted. Another build (the Linux release) was running during part of the later measurements.

## Existing tools against the baseline (same fixture generator)

| Measurement | Baseline (audit) | This candidate (re-measured 2026-12-09) | Note |
| --- | --- | --- | --- |
| `read_file`, 200-line file | 0.20 ms | 0.20 ms | unchanged within noise |
| `search_text` literal, 400 files | 36 ms | 36.3 ms | unchanged within noise |
| `search_text` literal, 4000 files | 346 ms | 333 ms | unchanged within noise |
| `list_files`, 400 files | 1.5 ms | 1.48 ms | unchanged within noise |
| `edit_file`, one exact edit | 0.5 ms | 0.50 ms | unchanged within noise |

## New operations

| Measurement | p50 | p95 | Note |
| --- | --- | --- | --- |
| `read_file` with `anchors` | 0.63 ms | 0.75 ms | |
| `read_file` with `outline` (native outline, 200 lines) | 8.0 ms | 8.3 ms | tree-sitter parse included |
| `ast_search` (one pattern, one file) | 4.7 ms | 5.2 ms | |
| `edit_lines`, read anchor + apply | 1.0 ms | 1.3 ms | |
| `git_hunks`, 100-file repository | 308 ms | 185 ms (p95 210) | `snapshot` now starts 2 Git processes instead of 4 (the git directory is cached and the branch is read from the HEAD file) |
| `git_commit_plan` + `git_commit_apply`, one file, no hooks | 1.41 s | 1.46 s (p95 1.47) | slightly slower on purpose: apply now also hashes the planned content, checks each staged blob, verifies the commit tree and refreshes the user's index under the lock |
| isolation primitives create + remove, 100-file repository | 228 ms | 233 ms | used by experiments only; agents no longer use isolated copies |

The Git numbers are dominated by Windows process creation. **Git process starts, counted** with a `git` shim on Debian
(`git_commit_plan` of two groups: 17 starts; `git_commit_apply` of three groups with a new file and a deletion: 107 starts, roughly 35 per
group including the checks before and after; the count before this candidate was not measured). Test repositories are now copied from a seeded template instead of
being rebuilt with six Git starts per test, which is what removes the Windows CI timeouts. macOS was not measured.

## Browser runtime memory

| Backend | Measurement | Note |
| --- | --- | --- |
| Installed browser (Chrome, Windows, headless, `about:blank`, fresh profile, 5 s after start) | 13 processes, 659 MiB working set in total | measured with `Get-Process` over the process tree started for that profile; one session per browser process |
| Integrated Browser | not measured separately | the tab lives inside the editor's own browser process, so its cost cannot be separated from the editor; CodeMCP adds one loopback WebSocket and no process |


## Binary size and load cost (release profile, win32-x64)

| Artifact | Release candidate 1 | This candidate | Note |
| --- | --- | --- | --- |
| single VSIX, win32-x64 | 1.98 MB + 5.38 MB (two VSIX) | 12.27 MB (one VSIX) | gateway and native module are in one package now |
| single VSIX, linux-x64 | not recorded | 13.58 MB | |
| native module (uncompressed), win32-x64 | not recorded | 24.6 MB | `vsce` warns about its size |

Loading the native module in a Node process: 4.2 ms and +1.5 MiB RSS (debug build, cold file cache not forced). The first
outline call parsed a 48 KB Rust source in about 40 ms and the second in about 35 ms. Downloaded WASM grammars are not part
of the package: each is fetched on demand, verified against its pinned SHA-256 and size, and loaded only then. The cold-load
cost of a WASM grammar is not measured by the repeatable benchmark and is therefore not stated here.
