# Upstream sources

Machine-readable inventory of third-party source incorporated into first-party crates. Each entry is added in the change that
imports the source. Attribution and licences are preserved (`THIRD_PARTY_NOTICES.md`, `UPSTREAM-LICENSE` inside each crate);
upstream names are allowed only here, in notices and in comments. The block below is plain YAML: `scripts/verify-notices.mjs`
parses it and checks every `codemcp_path` and `license_file` against the tree.

```yaml
reference_only:
  - repository: can1357/oh-my-pi
    commit: 9fb37e220c7933149cbd452816ec70d8acda9265
    license: MIT
    copyright: ["Mario Zechner", "Can Bölük", "Stencil Labs, Inc."]
    note: other upstream packages were audited read-only; nothing else is incorporated (see source-adoption.md)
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
```
