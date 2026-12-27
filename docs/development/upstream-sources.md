# Upstream sources

**Language:** English · [Tiếng Việt](../vi/development/upstream-sources.md).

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
    note: other upstream packages were audited read-only; nothing else is incorporated
  - repository: Pedrvisk/camoufox-rust
    commit: 933ae2e8ba7a00e254b4d4075eb0e85a527289fc
    license: MPL-2.0
    copyright: ["Pedro"]
    note: read-only reference for the Juggler pipe handshake; crates/camoufox is original code and no source was copied
  - repository: jo-inc/camofox-browser
    commit: unpinned
    license: MIT
    copyright: ["jo-inc"]
    note: read-only reference for the browser tool contracts; the tools are rewritten and no source was copied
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
    changes: "ported as the crates shell-engine, shell-utils, shell-vfs, shell-xfs, shell-iso, shell-textdiff and shell-{grep-searcher,jaq-core,jaq-json,jaq-std} with upstream headers and notices kept; builds on stable (setsid via pre_exec, one const fn relaxed); the in-process git layers and the upstream vcs crate removed so git is always external; utilities limited to a curated set; see docs/development/shell-engine.md"
  - upstream: can1357/xutf
    release: "2.4.1"
    paths: [crates/shell-xutf/src]
    codemcp_path: crates/shell-xutf/
    license: MIT
    license_file: crates/shell-xutf/LICENSE
    changes: "the nightly-only core::simd is replaced by a scalar stand-in (src/psimd.rs); the crate's own test suite passes on stable"
  - upstream: rtk-ai/rtk
    commit: 878af7de99e0ba71da2e8fd996f6b52a1836e06c
    paths:
      - crates/shell-engine/src/minimizer
    codemcp_path: crates/shell-engine/src/minimizer
    license: MIT
    license_file: crates/shell-engine/NOTICE
    changes: "the output filters of the shell-output minimizer (declarative defs in src/minimizer/defs and the pytest state machine) as ported by oh-my-pi; the extension calls it through the native module (minimize_output) on the finished output of every shell, never inside the engine; the BUSL-1.1 engine/ and proxy/ directories of rtk are not used"
  - upstream: dashboardcn (NoahGdev/dashboardcn)
    release: "shadcn registry snapshot of 2026-12-15"
    paths: ["https://dashboardcn.com/r/{name}.json (repo github.com/NoahGdev/dashboardcn)"]
    codemcp_path: extensions/codemcp/src/components/registry/dashboardcn/
    license: MIT
    license_file: extensions/codemcp/src/components/registry/dashboardcn/LICENSE
    changes: "the bar takes its segment colours from the caller (host tones) instead of the chart palette; the bar width transition stops with prefers-reduced-motion; import paths point at the local cn and format"
  - upstream: reui (keenthemes/reui)
    release: "shadcn registry snapshot of 2026-12-15"
    paths: ["registry item timeline, free primitive (reui.io/r)"]
    codemcp_path: extensions/codemcp/src/components/registry/reui/
    license: MIT
    license_file: extensions/codemcp/src/components/registry/reui/LICENSE
    changes: "the viewport (max-sm) rule of the date label is dropped because the page lays out by container width"
  - upstream: LocalMode (LocalMode-AI/LocalMode)
    release: "shadcn registry snapshot of 2026-12-15"
    paths: ["registry item ui/conversation/system-notice-banner (localmode.ai/r)"]
    codemcp_path: extensions/codemcp/src/components/registry/localmode/
    license: MIT
    license_file: extensions/codemcp/src/components/registry/localmode/LICENSE
    changes: "rewritten around host-supplied icon and tone: the local-first notice kinds, lucide icons, built-in English copy, the dismiss button and its shadcn Button import are removed; theme tokens replace fixed amber colours"
  - upstream: EvilCharts (legions-developer/evilcharts)
    release: "shadcn registry snapshot of 2026-12-15"
    paths: ["registry items recharts-chart, recharts-tooltip, recharts-legend, recharts-background, recharts-pie-chart (evilcharts.com/r)"]
    codemcp_path: extensions/codemcp/src/components/registry/evilcharts/
    license: MIT
    license_file: extensions/codemcp/src/components/registry/evilcharts/LICENSE
    changes: "the <style> element that the chart injected with innerHTML (refused by the Webview CSP) is replaced by colour variables set on the chart container through the style property; the motion (framer) dependency is removed: the loading skeleton sector is a static group; the loading text goes through tr(); one index guard for noUncheckedIndexedAccess"
  - upstream: Dice UI (sadmann7/diceui)
    release: "shadcn registry snapshot of 2026-12-15"
    paths: ["registry item status, radix variant (diceui.com/r)"]
    codemcp_path: extensions/codemcp/src/components/registry/diceui/
    license: MIT
    license_file: extensions/codemcp/src/components/registry/diceui/LICENSE
    changes: "fixed palette colours replaced by the success/warning/foreground tokens; text-xs minimum; the pulsing ring stops with prefers-reduced-motion"
  - upstream: tree-sitter-elisp (Wilfred Hughes)
    release: "crate 1.7.2, as locked in Cargo.lock"
    paths: ["grammar compiled to a wasm module"]
    codemcp_path: crates/ast/tests/fixtures/elisp/
    license: MIT
    license_file: crates/ast/tests/fixtures/elisp/LICENSE
    changes: "test fixture only, never shipped"
```
