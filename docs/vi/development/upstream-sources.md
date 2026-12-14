# Nguồn upstream và thành phần bên thứ ba

**Ngôn ngữ:** [English](../../development/upstream-sources.md) · **Tiếng Việt**.

Đây là danh sách **machine-readable** các nguồn bên thứ ba được kết hợp vào các crate CodeMCP sở hữu. Mỗi mục được thêm vào cùng thay đổi import source tương ứng. Thông tin tác giả và license luôn được giữ (`THIRD_PARTY_NOTICES.md`, `UPSTREAM-LICENSE` bên trong crate); tên upstream chỉ được phép xuất hiện trong tài liệu nguồn, thông báo giấy phép và chú thích.

Block YAML phía dưới được **giữ nguyên theo bản tiếng Anh** vì script `scripts/verify-notices.mjs` parse và kiểm tra từng trường `codemcp_path`, `license_file` trong repository. Không dịch các khóa, commit SHA, file path, SPDX license hoặc giá trị `changes` trong dữ liệu máy đọc được; chỉnh chúng có thể làm hỏng kiểm chứng nguồn.

**Cách đọc:** `reference_only` là nguồn chỉ tham khảo, không copy code; `incorporated` là những thành phần đã tích hợp thật. `upstream`/`release`/`commit` định danh phiên bản; `paths` ghi các file đã sử dụng; `codemcp_path` ghi vị trí trong CodeMCP; `license_file` trỏ đến bản license giữ kèm; `changes` mô tả các sửa đổi so với upstream.

```yaml
reference_only:
  - repository: can1357/oh-my-pi
    commit: 9fb37e220c7933149cbd452816ec70d8acda9265
    license: MIT
    copyright: ["Mario Zechner", "Can Bölük", "Stencil Labs, Inc."]
    note: other upstream packages were audited read-only; nothing else is incorporated
# The change journal and drafts, the parse cache and stored command output were designed after reading the same project's
# selective-commit attribution, `crates/ast/src/parse_cache.rs` and output-sink code (MIT). They are written for this codebase
# (ast-grep documents, the host editor adapter, the alternate-index commit engine); no upstream source was copied for them.
incorporated:
  - upstream: can1357/oh-my-pi
    commit: 9fb37e220c7933149cbd452816ec70d8acda9265
    paths: [crates/diff/src/lib.rs]
    codemcp_path: crates/diff/src/lib.rs
    license: MIT
    license_file: crates/diff/UPSTREAM-LICENSE
    changes: "SIMD line tokenizer (nightly-only xutf) replaced by split_inclusive; unified_diff text renderer added; upstream unit tests kept; git apply round-trip test added"
  - upstream: can1357/oh-my-pi
    commit: 9fb37e220c7933149cbd452816ec70d8acda9265
    paths:
      - crates/ast/src/language/mod.rs
      - crates/ast/src/language/grammar.rs
      - crates/ast/src/language/parsers.rs
      - crates/ast/src/language/wasm_grammars.rs
      - crates/ast/src/outline.rs
    codemcp_path: crates/ast/src/
    license: MIT
    license_file: crates/ast/UPSTREAM-LICENSE
    changes: "language registry (57 languages, 18 linked and 39 WebAssembly) and outline extractor forked with their unit tests; a loaded module must match its pinned size and SHA-256; Zig metavariable character changed to an ASCII one because the grammar does not lex the upstream character; outline names fall back to the first identifier child for grammars without a name field; installer, status and registry tests added"
  - upstream: stencil-hq/wasm-grammars
    release: v1
    paths: ["compiled grammar modules (fetched on explicit request, never bundled)"]
    codemcp_path: crates/ast/src/language/wasm_grammars.rs
    license: MIT (each compiled grammar carries its own notice)
    license_file: crates/ast/UPSTREAM-LICENSE
    changes: "per-asset file name, size and SHA-256 pinned in wasm_grammars.rs; downloaded only by an explicit approved request into the extension's private storage"
  - upstream: cloudflare/cloudflared
    release: "2026.9.1 (commit f11dea9cb7079e90a982c1a2d5548ab40847fdcf)"
    paths:
      - crates/cf-tunnel/schema/tunnelrpc.capnp
      - crates/cf-tunnel/schema/quic_metadata_protocol.capnp
      - crates/cf-tunnel/cloudflare-edge-roots.pem
    codemcp_path: crates/cf-tunnel/
    license: Apache-2.0
    license_file: crates/cf-tunnel/UPSTREAM-LICENSE
    changes: "the Cap'n Proto schemas are copied with the Go annotations removed (generated Rust code committed under src/schema); the tunnel trust-anchor bundle is copied; the registration, stream and ingress protocol behaviour (stream signatures and framing, the registerConnection and updateConfiguration RPCs, ingress rule semantics, the Quick Tunnel provisioning endpoint) is reimplemented in Rust rather than translated line by line; the Go supervisor, proxy, datagram/ICMP/UDP, SOCKS, bastion and HTTP/2 transports are not carried over"
  - upstream: can1357/oh-my-pi
    commit: 0a7b644cc724bbedf7273f5e36fa2a56642b037b
    paths:
      - crates/shell-engine
      - crates/shell-utils
      - crates/shell-vfs
      - crates/shell-xfs
      - crates/shell-iso
      - crates/shell-textdiff
      - crates/shell-grep-searcher
      - crates/shell-jaq-core
      - crates/shell-jaq-json
      - crates/shell-jaq-std
    codemcp_path: crates/shell-engine/
    license: MIT
    license_file: crates/shell-engine/LICENSE-OMP
    changes: "ported as the crates shell-engine, shell-utils, shell-vfs, shell-xfs, shell-iso, shell-textdiff and shell-{grep-searcher,jaq-core,jaq-json,jaq-std} with upstream headers and notices kept; builds on stable (setsid via pre_exec, one const fn relaxed); the in-process git layers and omp-vcs removed so git is always external; utilities limited to a curated set; see docs/development/shell-engine.md"
  - upstream: can1357/xutf
    release: "2.4.1"
    paths: [crates/shell-xutf/src]
    codemcp_path: crates/shell-xutf/
    license: MIT
    license_file: crates/shell-xutf/LICENSE
    changes: "the nightly-only core::simd is replaced by a scalar stand-in (src/psimd.rs); the crate's own test suite passes on stable"
  - upstream: rtk-ai/rtk
    commit: 771733e79b5c1b654554a9344cabd14c75f32db1
    paths:
      - extensions/codemcp/src/workspace/output-filters.ts
    codemcp_path: extensions/codemcp/src/workspace/output-filters.ts
    license: Apache-2.0
    license_file: extensions/codemcp/src/workspace/output-filters-licenses/LICENSE-RTK-APACHE-2.0
    changes: "only the Apache-2.0 `rtk` crate's filter logic (src/cmds/rust/cargo_cmd.rs build and test filters, src/cmds/js/tsc_cmd.rs, src/cmds/js/vitest_cmd.rs) re-implemented in TypeScript; the BUSL-1.1 engine/ and proxy/ directories are not used; tee hints and JSON-diagnostic paths dropped; runs whose result the recognised lines do not explain are passed through"
  - upstream: can1357/oh-my-pi
    commit: 0a7b644cc724bbedf7273f5e36fa2a56642b037b
    paths:
      - extensions/codemcp/src/workspace/output-filters.ts
    codemcp_path: extensions/codemcp/src/workspace/output-filters.ts
    license: MIT
    license_file: extensions/codemcp/src/workspace/output-filters-licenses/LICENSE-OMP-MIT
    changes: "the pytest state machine of crates/shell/src/minimizer/filters/python.rs (itself adapted from rtk) re-implemented in TypeScript; applied to the final response only, never inside the engine"
```