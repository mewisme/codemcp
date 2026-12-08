# Source adoption decisions

Upstream reference: Oh My Pi (`can1357/oh-my-pi`, MIT) at `9fb37e220c7933149cbd452816ec70d8acda9265`, read-only. Newer upstream
revisions are compared before any adoption and each adopted file set records its exact commit in `upstream-sources.md`.

State at this audit: no upstream source has been copied yet. `codemcp-ast` is written on `ast-grep-core` and tree-sitter, and
`codemcp-edit` is written directly (LINE#HASH anchors, `similar` for diffs). Both are the places adopted code is merged in, in
place, with `codemcp-*` names only; upstream names appear in this file, `upstream-sources.md` and notices.

Upstream sizes below are Rust lines at the pin. MSRV note: upstream builds with Rust 1.101, this workspace declares 1.89 and builds
with 1.100, so adopted code must compile on the workspace MSRV or the MSRV is raised with evidence.

| Upstream | CodeMCP package | Local equivalent now | Strategy | Closure and limits | Status |
|---|---|---|---|---|---|
| `ast` (9.2k) | `codemcp-ast` | 7 languages via `ast-grep-language`; search, outline, rewrite | adopt-source into the existing crate: 57-language registry (18 linked, 39 WASM), parse cache, block/summary analysis | tree-sitter, `ast-grep-core`; `wasmtime`/Cranelift only behind a feature; grammar downloader must be written in Rust (upstream's lives in TypeScript); asset manifest pinned with size and SHA-256 | planned |
| `edit` (40k) | `codemcp-edit` | LINE#HASH anchors, overlap and CRLF handling, editor-side apply | extract-module: hashline grammar, patch modes, error taxonomy, staged previews; keep the editor `EditWriter` | depends on ast, diff, xfs; notebook and sloppy modes only if a requirement appears | planned |
| `diff` (1.3k) | `codemcp-diff` | `similar` unified diff | adopt-source (small, independent) | no dependencies: `xutf` needs a nightly compiler, so tokenization uses `split_inclusive` | **adopted**; `codemcp-edit` renders diffs with it |
| `xfs` (23k) | `codemcp-xfs` | editor `findFiles` + JS or native regex scan | adapt-algorithm, benchmark-gated (baseline: 36 ms literal search over 400 files) | `grep-*`, `pcre2-sys` (C build), vendored `grep-searcher` patch | planned, gated |
| `vfs` (11k) | `codemcp-vfs` | `FileAccess` seam in the workspace extension | adapt-algorithm: provider abstraction only where Rust needs file access | tokio, async-trait | planned, gated |
| `vcs` (18k) | `codemcp-vcs` | `git` argv helper (read-only) | adopt Git parts; trim Jujutsu | `gix`; `jj-lib` removed unless justified | planned |
| `iso` (5k) | `codemcp-iso` | none | adopt-source with Git worktree fallback | tokio, diff, `xutf` | planned |
| `web` (41k) | `codemcp-web` | none | extract-module (HTML/XML extraction) only for authorized reads | `html5ever`, `quick-xml`; fetch policy stays in the gateway | optional |
| `shell` (366k) | existing process module | `runner.ts` plus the new process supervisor | extract-module: process groups, Job Objects, output bounding | no Bash engine | planned |
| `builtins` | existing utilities | none needed | extract-module only for a measured gap | large third-party graph | rejected for wholesale import |
| `natives`, `predict`, `voice` | none | none | reject | unrelated runtimes and an all-in-one NAPI addon | rejected |

Language registry commitments: 57 variants, 18 native and 39 WASM kept distinguishable; statuses `unsupported`, `not installed`,
`offline`, `rejected`, `checksum mismatch`, `parse error`, `query unsupported`, `cancelled`, `timeout`; grammar cache in the
extension's private storage; grammar downloads carry no project data; no claim of equal semantic quality beyond tested languages.
