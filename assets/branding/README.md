# CodeMCP — Monogram 06

The C and M form a single connected silhouette. The standalone mark is centered in a square canvas, with transparent backgrounds and the maximum practical width. The horizontal wordmark intentionally uses a wide aspect ratio.

## Asset selection

| Surface | Recommended file |
| --- | --- |
| Marketplace / extension icon | png/light/codemcp-solid-light-512.png (one fixed manifest icon works in both themes) |
| VS Code Activity Bar | svg/native/codemcp-activitybar.svg (24 × 24, single-color outline) |
| Webview heading | svg/light/codemcp-wordmark-light.svg or dark counterpart |
| Webview brand glyph | solid or regular, selected for the theme |
| Small navigation icon | outline for the current theme |
| Neutral brand mark | monochrome for the current theme |
| High contrast | SVG files in svg/native |
| Inline SVG inheriting CSS text color | svg/native/codemcp-current-color.svg |

Solid and regular marks use clay #C6613F on light surfaces and terracotta #D97757 on dark surfaces. Outline marks use #5E5B57 and #C5C3BF. Monochrome marks use #201F1D and #FAF9F5. The Activity Bar SVG is white so it can be used as a single-color native icon. Select colors according to the actual surface contrast. For dark/light theme-specific assets, the suffix describes the background the icon is designed to appear on.

- Solid, outline, regular and monochrome share the same vector path.
- Outline uses a thin contour; regular is a thicker accent-colored contour.
- PNG standalone assets are square, from 16 to 1024 px.
- Horizontal wordmark PNGs are exported at 256, 512, 1024 and 2048 px widths.
- All logo SVG/PNG assets have transparent backgrounds. The preview has display backgrounds only.
- Wordmark lettering is converted to vector paths and does not require a locally installed font.

## Where CodeMCP uses these files

This directory is the canonical, unmodified set (14 SVG, 98 PNG). `Manrope-OFL.txt` is the licence of the typeface the wordmark lettering was drawn from. The package ships only the runtime subset: `scripts/bundle.mjs` copies it into `extensions/codemcp/media/branding/` and `scripts/verify-vsix.mjs` checks that it is in the VSIX.

| Surface | File | Where it is wired |
| --- | --- | --- |
| Extension icon | `png/light/codemcp-solid-light-512.png` | `icon` in `extensions/codemcp/package.json` |
| Activity Bar | `svg/native/codemcp-activitybar.svg` | `contributes.viewsContainers` |
| Editor tabs (Control Center, approval and consent pages, browser viewer) | `svg/*/codemcp-outline-*.svg`, `svg/native/codemcp-high-contrast-*.svg` | `extensions/codemcp/src/ui/branding.ts` |
| Control Center, sidebar and approval/consent page headers | `svg/*/codemcp-regular-*.svg`, high contrast | `.cm-brand-mark` in `extensions/codemcp/src/theme/globals.css` |
| Project and documentation READMEs | `svg/*/codemcp-wordmark-*.svg` | `<picture>` in each README |
| Marketplace README | `png/*/codemcp-wordmark-*-1024.png` | `extensions/codemcp/README.md` (the Marketplace refuses SVG) |

Do not change the geometry or stroke widths, add backgrounds or effects, introduce other colours, or create unofficial variants.
