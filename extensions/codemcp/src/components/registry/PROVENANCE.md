# Vendored registry components

Every file below was copied from a shadcn-compatible registry (Radix variant) by `shadcn view`, read in full, and changed only as
listed. The licence of each vendor is next to the files (`<vendor>/LICENSE`, all MIT) and in `THIRD_PARTY_NOTICES.md`. No file
loads anything at run time: no remote asset, no fetch, no `eval`, no HTML injection, no Base UI. Registry JSON carries no version
or hash, so the snapshot date is the reference. The inventory of every catalogue item (used, alternative, not applicable,
blocked) is `docs/development/webview-components.md`; `test/webview-registry-usage.test.ts` reads the table below.

Date of every snapshot: 2026-12-15.

| Registry | Item | Local file | Source | Local changes |
| --- | --- | --- | --- | --- |
| reui | timeline | reui/timeline.tsx | https://reui.io/r/radix-mira/timeline.json | dropped the viewport `max-sm` rule on the date label |
| localmode | ui/conversation/system-notice-banner | localmode/system-notice-banner.tsx | https://localmode.ai/r/ui/conversation/system-notice-banner.json | rewritten around host-supplied icon and tone; notice kinds, lucide icons, English copy and dismiss button removed; theme tokens |

The table filter (`src/components/ui/faceted.tsx`) and the data table (`src/components/data-table/`) come from Dice UI too; they live
beside the shadcn components they extend, and `diceui/LICENSE` covers them.

## npm package, not vendored

| Package | Version | Licence | Used by |
| --- | --- | --- | --- |
| morphicons | 2.0.2 | MIT (https://github.com/guillermolg00/morphicons, `npm view morphicons license`) | `components/app/morph-chevron.tsx`: the disclosure chevron morphs from right to down; it swaps without animation when the system or the editor asks for less motion |
