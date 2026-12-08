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
| `ast` (9.2k) | `codemcp-ast` | search, outline and rewrite on the forked registry | adopt-source into the existing crate: 57-language registry (18 linked, 39 WASM), outline extractor; parse cache, block and summary analysis stay available upstream for resources and summaries | tree-sitter 0.26, `ast-grep-core` 0.41; `wasmtime` and CMake behind the default `wasm` feature; the downloader is split: the extension fetches the pinned asset, Rust verifies and installs it | **adopted** (registry, outline, installer); summaries later |
| `edit` (40k) | `codemcp-edit` | LINE#HASH anchors, overlap, CRLF and Unicode handling, editor-side apply, diff via `codemcp-diff` | use-existing; the structured-JSON operations fit MCP tool arguments, while upstream's hashline mode is a text patch grammar tied to its own prompts and streaming previews; notebook and sloppy modes have no requirement | depends on ast, diff, xfs and a 10k-line patch engine | **rejected for wholesale import** (revisit per behavior; error taxonomy ideas adopted by reading, not copying) |
| `diff` (1.3k) | `codemcp-diff` | `similar` unified diff | adopt-source (small, independent) | no dependencies: `xutf` needs a nightly compiler, so tokenization uses `split_inclusive` | **adopted**; `codemcp-edit` renders diffs with it |
| `xfs` (23k) | `codemcp-xfs` | editor `findFiles` + JS or native regex scan | benchmark-gated: literal search over 800k lines (4000 files) takes 346 ms p50, linear in size (400 files: 36 ms); acceptable for MCP use, while a native walker would bypass the editor's excludes, dirty buffers and remote locality | `grep-*`, `pcre2-sys` (C build), vendored `grep-searcher` patch | **not adopted**; revisit when a measured workload exceeds one second |
| `vfs` (11k) | `codemcp-vfs` | `FileAccess` seam in the workspace extension (editor buffers, remote hosts) | use-existing: the seam already is the provider abstraction, and Rust needs no second one until a native crate reads files itself | tokio, async-trait | **not adopted** |
| `vcs` (18k) | `codemcp-vcs` | `git` argv helper (read-only) | adopt Git parts; trim Jujutsu | `gix`; `jj-lib` removed unless justified | planned |
| `iso` (5k) | `codemcp-iso` | none | adopt-source with Git worktree fallback | tokio, diff, `xutf` | planned |
| `web` (41k) | `codemcp-web` | none | extract-module (HTML/XML extraction) only for authorized reads | `html5ever`, `quick-xml`; fetch policy stays in the gateway | optional |
| `shell` (366k) | existing process module | `runner.ts` plus the new process supervisor | extract-module: process groups, Job Objects, output bounding | no Bash engine | planned |
| `builtins` | existing utilities | none needed | extract-module only for a measured gap | large third-party graph | rejected for wholesale import |
| `natives`, `predict`, `voice` | none | none | reject | unrelated runtimes and an all-in-one NAPI addon | rejected |

Language registry commitments: 57 variants, 18 native and 39 WASM kept distinguishable; statuses `unsupported`, `not installed`,
`offline`, `rejected`, `checksum mismatch`, `parse error`, `query unsupported`, `cancelled`, `timeout`; grammar cache in the
extension's private storage; grammar downloads carry no project data; no claim of equal semantic quality beyond tested languages.
