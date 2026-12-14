# Vendored registry components

Every file below was copied from a shadcn-compatible registry (Radix variant) by `shadcn view`, read in full, and changed only as
listed. The licence of each vendor is next to the files (`<vendor>/LICENSE`, all MIT) and in `THIRD_PARTY_NOTICES.md`. No file
loads anything at run time: no remote asset, no fetch, no `eval`, no HTML injection, no Base UI. Registry JSON carries no version
or hash, so the snapshot date is the reference. The inventory of every catalogue item (used, alternative, not applicable,
blocked) is `docs/development/webview-components.md`; `test/webview-registry-usage.test.ts` reads the table below.

Date of every snapshot: 2026-12-15.

| Registry | Item | Local file | Source | Local changes |
| --- | --- | --- | --- | --- |
| dashboardcn | format | dashboardcn/format.ts | https://dashboardcn.com/r/format.json | none |
| dashboardcn | distribution-bar | dashboardcn/distribution-bar.tsx | https://dashboardcn.com/r/distribution-bar.json | `cn` import; bar width transition stops with prefers-reduced-motion |
| reui | timeline | reui/timeline.tsx | https://reui.io/r/radix-mira/timeline.json | dropped the viewport `max-sm` rule on the date label |
| localmode | ui/conversation/system-notice-banner | localmode/system-notice-banner.tsx | https://localmode.ai/r/ui/conversation/system-notice-banner.json | rewritten around host-supplied icon and tone; notice kinds, lucide icons, English copy and dismiss button removed; theme tokens |
| evilcharts | recharts-chart | evilcharts/recharts-chart.tsx | https://evilcharts.com/r/recharts-chart.json | injected `<style>` (innerHTML, refused by the CSP) replaced by colour variables on the container through the style property; loading text through `tr()`; one index guard |
| evilcharts | recharts-tooltip | evilcharts/recharts-tooltip.tsx | https://evilcharts.com/r/recharts-tooltip.json | import paths only |
| evilcharts | recharts-legend | evilcharts/recharts-legend.tsx | https://evilcharts.com/r/recharts-legend.json | import paths only |
| evilcharts | recharts-background | evilcharts/recharts-background.tsx | https://evilcharts.com/r/recharts-background.json | none |
| evilcharts | recharts-pie-chart | evilcharts/recharts-pie-chart.tsx | https://evilcharts.com/r/recharts-pie-chart.json | `motion` dependency removed (the loading skeleton sector is a static group); import paths |
| diceui | status | diceui/status.tsx | https://diceui.com/r/radix-mira/status.json | palette colours replaced by the success, warning and foreground tokens; `text-xs` minimum; pulse stops with prefers-reduced-motion |

## npm package, not vendored

| Package | Version | Licence | Used by |
| --- | --- | --- | --- |
| morphicons | 2.0.2 | MIT (https://github.com/guillermolg00/morphicons, `npm view morphicons license`) | `components/app/morph-chevron.tsx`: the disclosure chevron morphs from right to down; `reducedMotion="user"` swaps it without animation |
| recharts | 3.11.3 | MIT | the EvilCharts pie chart |
