# Upstream sources

Machine-readable inventory of third-party source incorporated into first-party crates. Each entry is added in the change that
imports the source. Attribution and licenses are preserved; upstream names are allowed only here, in notices and in comments.

```yaml
reference_only:
  - repository: can1357/oh-my-pi
    commit: 9fb37e220c7933149cbd452816ec70d8acda9265
    license: MIT
    copyright: ["Mario Zechner", "Can Bölük", "Stencil Labs, Inc."]
    note: audited read-only; nothing incorporated yet
  - repository: stencil-hq/wasm-grammars
    release: v1
    license: MIT (each compiled grammar carries its own notice)
    note: not yet used
incorporated:
  - upstream: can1357/oh-my-pi
    commit: 9fb37e220c7933149cbd452816ec70d8acda9265
    path: crates/diff/src/lib.rs
    codemcp_path: crates/diff/src/lib.rs
    license: MIT
    changes: "SIMD line tokenizer (nightly-only xutf) replaced by split_inclusive; unified_diff text renderer added; upstream unit tests kept; git apply round-trip test added"
```
