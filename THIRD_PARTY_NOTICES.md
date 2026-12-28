# Third-party notices

CodeMCP is MIT licensed (`LICENSE`). Parts of it were derived from other projects; their licences and copyright
notices are reproduced here and in the crate directories named below. The machine-readable inventory, with exact
upstream commits and a description of every change, is `docs/development/upstream-sources.md`.

## Oh My Pi (`can1357/oh-my-pi`), MIT

Used in `crates/diff` (the diff primitives) and `crates/ast` (the language registry and the symbol outline extractor),
forked from commit `9fb37e220c7933149cbd452816ec70d8acda9265` with changes listed in the inventory.

```text
MIT License

Copyright (c) 2025 Mario Zechner
Copyright (c) 2025-2026 Can Bölük
Copyright (c) 2026 Stencil Labs, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## stencil-hq/wasm-grammars (release v1), MIT

Compiled tree-sitter grammars are **not bundled**. One module is downloaded only when the user approves an explicit
request, and it is verified against the size and SHA-256 pinned in `crates/ast/src/language/wasm_grammars.rs`. Each
grammar carries its own upstream notice.

## lucide-static (icons), ISC and MIT

The Control Center, Sidebar, approval and viewer pages draw a fixed set of Lucide icons. `scripts/gen-icons.mjs` copies
their shapes into the page bundles at build time; no icon font and no full icon library ship.

```text
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

---

The following Lucide icons are derived from the Feather project:

airplay, alert-circle, alert-octagon, alert-triangle, aperture, arrow-down-circle, arrow-down-left, arrow-down-right, arrow-down, arrow-left-circle, arrow-left, arrow-right-circle, arrow-right, arrow-up-circle, arrow-up-left, arrow-up-right, arrow-up, at-sign, calendar, cast, check, chevron-down, chevron-left, chevron-right, chevron-up, chevrons-down, chevrons-left, chevrons-right, chevrons-up, circle, clipboard, clock, code, columns, command, compass, corner-down-left, corner-down-right, corner-left-down, corner-left-up, corner-right-down, corner-right-up, corner-up-left, corner-up-right, crosshair, database, divide-circle, divide-square, dollar-sign, download, external-link, feather, frown, hash, headphones, help-circle, info, italic, key, layout, life-buoy, link-2, link, loader, lock, log-in, log-out, maximize, meh, minimize, minimize-2, minus-circle, minus-square, minus, monitor, moon, more-horizontal, more-vertical, move, music, navigation-2, navigation, octagon, pause-circle, percent, plus-circle, plus-square, plus, power, radio, rss, search, server, share, shopping-bag, sidebar, smartphone, smile, square, table-2, tablet, target, terminal, trash-2, trash, triangle, tv, type, upload, x-circle, x-octagon, x-square, x, zoom-in, zoom-out

The MIT License (MIT) (for the icons listed above)

Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Dependencies

The Rust crates compiled into the gateway and the native module, and the npm packages bundled into the Webview pages, are listed
with their licence texts in `THIRD_PARTY_LICENSES.txt` inside each VSIX. It is generated when the package is built. The SBOM
published with each release (`SBOM.cdx.json`) lists the same packages. `cargo deny check` checks the licences of the crates.

## PCRE2 and SLJIT, BSD

The crate `pcre2-sys` compiles PCRE2 and its SLJIT compiler into the gateway but ships no copy of their licences.

```text
Written by Philip Hazel
     Original API code Copyright (c) 1997-2012 University of Cambridge
          New API code Copyright (c) 2016-2024 University of Cambridge

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

    * Redistributions of source code must retain the above copyright notice,
      this list of conditions and the following disclaimer.

    * Redistributions in binary form must reproduce the above copyright
      notice, this list of conditions and the following disclaimer in the
      documentation and/or other materials provided with the distribution.

    * Neither the name of the University of Cambridge nor the names of its
      contributors may be used to endorse or promote products derived from
      this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.
```

```text
Stack-less Just-In-Time compiler

   Copyright Zoltan Herczeg (hzmester@freemail.hu). All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are
permitted provided that the following conditions are met:

  1. Redistributions of source code must retain the above copyright notice, this list of
     conditions and the following disclaimer.

  2. Redistributions in binary form must reproduce the above copyright notice, this list
     of conditions and the following disclaimer in the documentation and/or other materials
     provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDER(S) AND CONTRIBUTORS ``AS IS'' AND ANY
EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES
OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT
SHALL THE COPYRIGHT HOLDER(S) OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT,
INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED
TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR
BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN
ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## cloudflared (`cloudflare/cloudflared`), Apache-2.0

Used in `crates/cf-tunnel`: the Cap'n Proto schemas `tunnelrpc.capnp` and `quic_metadata_protocol.capnp` (Go annotations
removed), the published Cloudflare tunnel trust-anchor certificates (`cloudflare-edge-roots.pem`), and the wire protocol and
ingress behaviour that the crate reimplements in Rust. The material is taken from `cloudflared` 2026.9.1 (commit
`f11dea9cb7079e90a982c1a2d5548ab40847fdcf`). The full licence text is
`crates/cf-tunnel/UPSTREAM-LICENSE`. The crate's own Rust code is MIT like the rest of CodeMCP; the files listed above remain
under Apache-2.0. The Cloudflare and cloudflared names are used only to identify the upstream project; no endorsement by
Cloudflare is implied.

## Camoufox (`daijro/camoufox`), MPL-2.0 (downloaded at run time, not distributed)

The browser engine of the browser tools is Camoufox, a modified Firefox, taken from the newest release that is not a prerelease. CodeMCP does not
bundle or redistribute it in the extension: it downloads the release archive from `mewisme/camoucat-mirror` on GitHub (an
unmodified copy of the publisher's release assets) into private extension storage after you install it from Runtimes &
Assets, verifies its SHA-256 and keeps it out of the VSIX. Firefox and Camoufox are covered by the
Mozilla Public License 2.0 and their own component licences, shipped inside the archive. `crates/camoufox` speaks the browser's
Juggler automation protocol; it is original code written for CodeMCP after reading the protocol sources that ship inside the
archive and the published behaviour of `Pedrvisk/camoufox-rust` (MPL-2.0) and `jo-inc/camofox-browser`; no source of either was
copied. The Camoufox and Firefox names are used only to identify the upstream projects.

## CPython (`astral-sh/python-build-standalone`), PSF-2.0 (downloaded at run time, not distributed)

When the machine has no usable Python, the eval runtime downloads a CPython build published by
`astral-sh/python-build-standalone` into private extension storage and verifies its SHA-256. CodeMCP does not bundle or
redistribute it. CPython is covered by the PSF License; the licences of the libraries built into it are shipped inside the
archive. The Python name is used only to identify the upstream project.

## RTK (`rtk-ai/rtk`), MIT (output filters only)

Used in `crates/shell-engine/src/minimizer`: the output filters of the shell-output minimizer, as ported by Oh My Pi (MIT,
see above) from the `rtk` repository, including the `pytest` state machine (commit
`878af7de99e0ba71da2e8fd996f6b52a1836e06c`). The extension calls them through the native module on the finished output of
every shell. Copyright the RTK authors. The licence text is `crates/shell-engine/NOTICE`. The BUSL-1.1 `engine/` and `proxy/`
directories of that repository are not used.

## Webview component registries, MIT

The Control Center Webview vendors a few shadcn-registry components under `extensions/codemcp/src/components/registry/<vendor>/`,
each next to its licence file, with the item, source and local changes listed in `extensions/codemcp/src/components/registry/PROVENANCE.md`
and in the inventory. The copyright holders are:

- dashboardcn (NoahGdev/dashboardcn): Copyright (c) 2026 dashboardcn contributors (`extensions/codemcp/src/components/registry/dashboardcn/LICENSE`)
- reui (keenthemes/reui): Copyright (c) 2025 Keenthemes Inc (`extensions/codemcp/src/components/registry/reui/LICENSE`)
- LocalMode (LocalMode-AI/LocalMode): Copyright (c) 2025 LocalMode (`extensions/codemcp/src/components/registry/localmode/LICENSE`)
- EvilCharts (legions-developer/evilcharts): Copyright (c) 2026 Gurbinder (`extensions/codemcp/src/components/registry/evilcharts/LICENSE`)
- Dice UI (sadmann7/diceui): Copyright (c) 2024 Sadman Sakib (`extensions/codemcp/src/components/registry/diceui/LICENSE`)

The npm package `morphicons` (MIT, Copyright (c) 2026 Guillermo, https://github.com/guillermolg00/morphicons) is a normal dependency of the Webview bundle; its licence text is in `THIRD_PARTY_LICENSES.txt`.
