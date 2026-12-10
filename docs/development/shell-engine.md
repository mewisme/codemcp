# Embedded shell engine (ported from oh-my-pi)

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
| `codemcp-shell-engine` (`omp_shell`) | `crates/shell` | Bash 5.3 VM, sessions, `execute_shell_streams` |
| `codemcp-shell-utils` (`omp_builtins`) | `crates/builtins` | curated `util.*` features only (see `crates/shell-engine/Cargo.toml`) |
| `codemcp-shell-vfs`, `-xfs`, `-iso`, `-textdiff` | `crates/{vfs,xfs,iso,diff}` | |
| `xutf`, `grep-searcher`, `jaq-core`, `jaq-json`, `jaq-std` | `crates/vendor/*`, xutf 2.4.1 | patched in via `[patch.crates-io]` because other crates depend on them by name |
| `codemcp-shell-worker` | CodeMCP code | frame protocol, worker loop |

## Changes against upstream

Upstream builds with a nightly compiler; CodeMCP builds with the pinned stable (see `rust-toolchain.toml`).

- `xutf`: the nightly-only `core::simd` is replaced by a scalar stand-in (`crates/shell-xutf/src/psimd.rs`); the crate's own test suite passes on stable.
- `CommandExt::setsid` (unstable) is replaced by `pre_exec` + `setsid(2)` (`crates/shell-utils/src/host.rs`), the same call std makes.
- One `const fn` that called a method only const on newer compilers is no longer `const` (`bash/vm/proc.rs`).
- oh-my-pi's in-process `git` layers and the `omp-vcs` crate are removed: `git` is always the external executable (`crates/shell-engine/src/git/mod.rs`, `tools/mod.rs`).
- Utilities not curated for CodeMCP (perl, rsync, tar, watchexec, open, ast-grep) and their dependencies are removed. Remaining optional utilities are enabled one by one in `crates/shell-engine/Cargo.toml`.
- Package names, dependency specs and lints: the ported crates carry their own relaxed lint tables (CodeMCP's `unsafe_code = "deny"` and clippy `-D warnings` apply to CodeMCP-owned crates only).
- Release builds use CodeMCP's `panic = "abort"`: a panic inside a utility ends the worker, which the host reports as a failed run (never replayed).

## Updating from upstream

Pin a new upstream commit, diff the listed crates against the previous pin, re-apply the changes above, then run the
workspace gates (`cargo test -p codemcp-shell-worker`, `cargo deny check`, `pnpm run verify:notices`). Never track
upstream `main` in CI.
