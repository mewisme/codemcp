# Performance against the audit baseline

Measured with the opt-in benchmark `extensions/workspace/test/bench.test.ts` (`CODEMCP_BENCH=1`, files via
`CODEMCP_BENCH_FILES`) on one Windows 11 x64 machine (20 logical CPUs), Node v26 for the benchmark process, debug-profile native
module, warm file cache, a fake editor in place of VS Code. The numbers cover tool logic, native code and file system access,
not editor providers or remote latency. p50 of 10-50 runs after one warm-up; variance between runs of the same command was
below 10% except where noted. Another build (the Linux release) was running during part of the later measurements.

## Existing tools against the baseline (same fixture generator)

| Measurement | Baseline (audit) | Release candidate | Note |
| --- | --- | --- | --- |
| `read_file`, 200-line file | 0.20 ms | 0.18-0.21 ms | unchanged within noise |
| `search_text` literal, 400 files | 36 ms | 34.3 ms | unchanged within noise |
| `search_text` literal, 4000 files | 346 ms | 333 ms | unchanged within noise |
| `list_files`, 400 files | 1.5 ms | 1.65 ms | unchanged within noise |
| `edit_file`, one exact edit | 0.5 ms | 0.53 ms | unchanged within noise |

## New operations

| Measurement | p50 | p95 | Note |
| --- | --- | --- | --- |
| `read_file` with `anchors` | 0.63 ms | 0.75 ms | |
| `read_file` with `outline` (native outline, 200 lines) | 8.0 ms | 8.3 ms | tree-sitter parse included |
| `ast_search` (one pattern, one file) | 4.7 ms | 5.2 ms | |
| `edit_lines`, read anchor + apply | 1.0 ms | 1.3 ms | |
| `git_hunks`, 100-file repository | 308 ms | 322 ms | roughly ten `git` process starts on Windows (estimated from the code path, not counted); not native code |
| `git_commit_plan` + `git_commit_apply`, one file, no hooks | 1.41 s | 1.42 s | several dozen `git` starts (alternate index, verification, index refresh; the count was not measured) |
| isolated copy create + remove, 100-file repository | 228 ms | 230 ms | `git worktree add`, live-change capture, baseline tree |

The Git numbers are dominated by Windows process creation; Linux and macOS were not measured. No claim of an improvement is
made for any row: the new operations have no baseline, and the existing ones did not change.

## Binary size and load cost (release profile, win32-x64)

| Artifact | Release candidate 1 | This candidate | Cause |
| --- | --- | --- | --- |
| workspace VSIX | 1.98 MB | 7.28 MB | native module now carries the 57-language registry (18 linked grammars, `wasmtime` for the rest), `ruzstd`, the edit, diff and Git engines |
| native module (uncompressed) | not recorded | 24.7 MB | `vsce` warns about its size |
| UI VSIX (gateway) | 5.38 MB | 5.43 MB | gateway gained tool schemas only |

Loading the native module in a Node process: 4.2 ms and +1.5 MiB RSS (debug build, cold file cache not forced). The first
outline call parsed a 48 KB Rust source in about 40 ms and the second in about 35 ms. Downloaded WASM grammars are not part
of the package: each is fetched on demand, verified against its pinned SHA-256 and size, and loaded only then. The cold-load
cost of a WASM grammar is not measured by the repeatable benchmark and is therefore not stated here.
