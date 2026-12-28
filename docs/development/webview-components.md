# Webview component inventory

Every item of the shadcn core catalogue, of the three registries wired in `extensions/codemcp/components.json` (@reui, @localmode,
@diceui) and of two reviewed but not used (@dashboardcn, @evilcharts) was fetched with `shadcn view` and scanned for Base UI or React Aria imports, network calls, remote
URLs, `eval`, injected HTML or `<style>` elements (CSP), Next.js and analytics code. Status: **used** (imported by a Control
Center route or by a component a route renders), **applicable-alternative** (clean and fitting, but another component already serves
or the host does not send the data yet), **not-applicable** (no CodeMCP feature needs it), **blocked** (breaks a rule, is licensed
restrictively, or could not be reviewed: never installed). All licences are MIT. The vendored files, their sources and local
changes are in `extensions/codemcp/src/components/registry/PROVENANCE.md`; `test/webview-registry-usage.test.ts` keeps the adoption honest.
Vendored items are listed individually; other items are grouped by reason.

## CodeMCP Design System

- `src/theme/tokens.css`: every colour, radius, control height, type size, motion time and the float shadow, as `--ds-*`
  on `body`, one set per theme kind. High contrast maps them all to the editor theme. No other stylesheet names a colour.
- `src/theme/globals.css`: maps the shadcn variables onto those tokens. `console.css`: Control Center, decision pages and
  viewer. `sidebar.css`: the sidebar view, whose surface and text both follow the editor's side bar (a light theme may have a
  dark one). `test/webview-contrast.test.ts` measures text against its surface.
- Less motion: `globals.css` stops animations when the system asks for it and when the editor does (`workbench.reduceMotion`).
- Structure comes from type, spacing and hairlines. Cards are only for settings groups; only floating layers cast a shadow.
- The solid accent is for what commits something (form save, dialog, decision, activate). A next step inside a page is a
  soft tint (`console.css`, "Button weight"); in the sidebar it is a text action on the row's second line.
- Screens are checked in a real window with `integration-tests/visual/*.mjs`, in light, dark and high contrast.
- What a page does when it is used (buttons, typing, focus, dialogs) is tested in a DOM: `test/*-dom.test.ts` start with
  `// @vitest-environment happy-dom` and draw through `test/support/dom.ts`. Nothing is laid out there: sizes and widths stay
  with the visual checks.

### Brand mark

The Control Center, sidebar and approval/consent page headers show the CodeMCP Monogram 06 Regular variant (High Contrast under high-contrast themes), selected by CSS on the body theme class. The variant rules for every surface are in [`assets/branding/README.md`](../../assets/branding/README.md).

## Grouped Settings Editor

All host-described configuration forms use the same **Grouped Settings Editor**: `webview/control-center/forms/form-block.tsx` renders shadcn/Radix `Card`, `CardHeader`, `CardContent` sections; `forms/sections.ts` groups only fields that the host actually supplied. This covers OpenAI/Cloudflare/Local connections, Telegram tokens, General Settings, Runtimes, Terminal, Logs, Browser and deprecated read-only settings. A section that has no visible fields is omitted; unknown future fields remain in an `Other settings` section.

`forms/fields.tsx` renders the accessible Radix `ToggleGroup` for short single-choice options, bounded `+ / −` number steppers, end-aligned switches and content-sized inputs. An info `Popover` exposes field defaults, setting origin and impact without repeating metadata in every row. Important security guidance stays readable without disclosure. Reset is an icon-only button, visible only when the field differs from its default. `Save / Cancel` uses the existing ButtonGroup and appears only for dirty/pending forms. CSS in `theme/console.css` uses container queries for VS Code's sidebar, split editor and full editor.

The Cloudflare Named fields are not grouped-settings cards: they are edited in a form editor (below).

## Focus ring and filter bars

- **Focus token.** `--ds-focus` (`theme/tokens.css`) is the only ring colour: the CodeMCP accent in light and dark, the
  theme's focus colour in high contrast and `Highlight` under forced colours. Use `:focus-visible`, never the editor's
  `focusBorder` or a new colour. One ring per control: an `input-group` (icon, input, shortcut) is outlined as a whole and its
  input has none. `test/webview-focus-contract.test.ts` guards this.
- **Filter bar.** A toolbar row with search and filters uses `FilterBar` (`webview/control-center/filter-bar.tsx`): search
  first and taking the free space, then filters, actions at the end; set `wide` for several filters or actions, and the
  search moves to its own row below when the bar is narrow. It is moved in the DOM so Tab follows what is seen; never
  reorder focusable content with CSS `order` or `flex-*-reverse`.
- **Drafts placement.** The host places the draft list below the page's tab strip (top of a page without tabs), so tabs do not
  move (`placeDrafts` in `ui/editors/drafts-block.ts`); the full list of the window is paged, 15 at a time.

**Authority is unchanged:** the Webview never defines setting keys, storage locations, permissions, confirmation rules or secret values. Source of truth remains `ui/forms/registry.ts`, `FormHost`, the existing `FormsStore` revision/conflict/IME rules and the typed `form.submit` message. Secret fields are never restored/persisted. New forms automatically get an ungrouped shadcn Card until a semantic grouping is added; `test/webview-settings-editor.test.ts` ensures every known form field maps exactly once.

## Form editors

Objects edited as a whole (Bearer token, endpoint profile, custom gateway, model, routing, Named Tunnel, OAuth client, MCP
server) open as virtual `codemcp://forms/<kind>/<id>.cmform` documents in a `CustomEditorProvider` (`ui/editors/vscode.ts`),
rendered by the `form-editor` entry (`webview/form-editor.tsx`, `webview/editor/App.tsx`, one `webview/editor/kinds/<kind>.tsx`
per kind). The URI is only a handle to a draft of this window and authorizes nothing.

- **Manual apply.** The provider fires no change event, so the document is never dirty and the VS Code save callbacks do
  nothing. The footer button and `codemcp.form.submit` (Ctrl+S / Cmd+S, only while the tab is active) submit; `Ctrl+W` runs the
  close prompt. A review is confirmed only by its button, with a token that dies with any change to the draft.
- **State.** The page posts every change (`editor.draft`, ordered by `seq`, at most 64 KiB of JSON); the host keeps it in
  memory only (`ui/editors/drafts.ts`: 30 minutes after the tab closes, at most 32 drafts). `retainContextWhenHidden` is off:
  the page is rebuilt from the host's state.
- **Submit.** The session (`ui/editors/session.ts`) locks the target, reloads it, compares `revision` (a difference shows the
  comparison), then calls the adapter once; it ignores repeated and stale messages.
- **Secrets** go through the tab's dialog surface (`dialogs.input`, `dialogs.reveal`), never through the draft or the state.
- **Layout.** `theme/editor.css`: fixed header and footer, one scrolling body, the Control Center's 640 to 1440 px range.
  Field groups (`.cm-editor-group` in `.cm-editor-groups[data-columns]`) take two columns from 760 px of body width and three
  from 960 px, using the space that is there.
- **Page floor.** 640 px is the narrowest *view* a page is laid out for, scrollbar included. The root reserves the vertical
  scrollbar (`scrollbar-gutter: stable`), so a 640 px view has about 625 px of content width: page shells use
  `min-width: var(--ds-page-floor)` (`theme/tokens.css`: the minimum less the scrollbar), never `var(--ds-page-min)`, and
  nothing inside a page assumes a full 640 px. Below a 640 px view only the document scrolls sideways. Decision pages, the
  browser viewer and the sidebar have no floor and follow their real width.

Reading width (`--ds-reading-width`, 760 px) applies to prose only: `.cc-reading`, the empty state and `.cm-editor-note`.
Forms, rows, help and labels use the available width.

## Shared notices and reference tables

The Control Center renders all `banner` blocks using one accessible notice body in
`webview/control-center/blocks.tsx`, for both LocalMode status notices and
actionable shadcn Alerts. The title and description are on separate lines; when
`notice-format.ts` detects multiple sentences or distinct `·`-delimited ideas,
the description is displayed as a compact, dotted list. Single-sentence notices
remain short paragraphs. No notice is parsed as HTML or Markdown; the host still
controls every word and action. Sentence boundaries are locale-aware, so version
numbers and addresses stay intact.

The `table` and `facts` blocks now share shadcn semantic Table primitives,
the `cc-static-table` appearance and larger 13.5px reading text. Label/value
facts use row-header semantics (`th scope="row"`) instead of a separate visual
list implementation. Both variants keep a focusable horizontally scrollable
region with unbroken cell content. Interactive Dice DataTables retain their own
sorting/filtering behavior and styling.

## Totals

| Source | Items | used | applicable-alternative | not-applicable | blocked |
| --- | --- | --- | --- | --- | --- |
| @diceui | 277 | 1 | 8 | 231 | 37 |
| @reui | 82 | 1 | 16 | 54 | 11 |
| @dashboardcn | 54 | 0 | 21 | 32 | 1 |
| @localmode | 147 | 1 | 12 | 123 | 11 |
| @evilcharts | 302 | 0 | 11 | 282 | 9 |
| @shadcn | 219 | 35 | 1 | 182 | 1 |

Morphicons (not a registry): npm package `morphicons` 2.0.2, MIT, https://github.com/guillermolg00/morphicons (`npm view morphicons license` = MIT, zero runtime dependencies, no network, sets SVG attributes only). **Used**: `components/app/morph-chevron.tsx`, the disclosure chevron of every `disclosure` block (Control Center pages with folded sections); it swaps without animating when the system or the editor (`workbench.reduceMotion`) asks for less motion.

## @shadcn

| Status | Items | Where used / reason |
| --- | --- | --- |
| used | index, style | src/theme/globals.css: base style: radix-mira via components.json |
| used | accordion | webview/control-center/forms/settings-groups.tsx: installed (Radix) |
| used | alert, card, checkbox | webview/approval/blocks.tsx: installed (Radix) |
| used | badge | components/app/status-badge.tsx: installed (Radix) |
| used | button | components/app/action-button.tsx: installed (Radix) |
| used | popover | webview/control-center/tables/grid-toolbar.tsx (the filters disclosure) and the faceted filter: installed (Radix) |
| used | separator, direction | components/data-table (faceted filter, view options, table) and the Item/Field/Decision page layouts: installed (Radix) |
| used | collapsible, radio-group | webview/control-center/blocks.tsx (`disclosure` blocks) and page-dialog.tsx (a choice): installed (Radix) |
| used | item, progress | webview/control-center/blocks.tsx: `list` rows are `Item`s (ItemRow); a pending download with a measured size shows `Progress` (host `Item.progress`, runtimes-page.ts pendingItems; never drawn without a real total) |
| used | tabs | webview/control-center/blocks.tsx: the host `tabs` block (tools and data pages, route navigation) |
| used | toggle-group, toggle | webview/control-center/blocks.tsx: the host `filters` block is a single-choice group (`ToggleGroup type=single`; items are `role=radio`) |
| used | resizable | webview/control-center/split-block.tsx: the master/detail splitter on pages from 860 px (keyboard: arrows, Home, End); narrower, the details expand under the selected row |
| used | tooltip | webview/control-center/App.tsx (full text of a truncated navigation label, only when it is cut) and forms/fields.tsx (icon-only tag remove button) |
| used | skeleton, spinner | webview/control-center/App.tsx (before the first host snapshot) and forms/form-block.tsx (Save pending: Spinner); no fake progress |
| used | command, dialog | through other ui components: installed (Radix) |
| used | dropdown-menu | components/data-table/data-table-column-header.tsx: installed (Radix) |
| used | empty | webview/control-center/tables/grid-block.tsx: installed (Radix) |
| used | field, switch, textarea | webview/control-center/forms/fields.tsx: installed (Radix) |
| used | input | webview/control-center/tables/grid-toolbar.tsx, blocks.tsx (`search`), forms: installed (Radix) |
| used | input-group, label | components/ui/command.tsx (faceted filter search), forms and grid toolbar: installed (Radix) |
| used | select | components/data-table/data-table-pagination.tsx: installed (Radix) |
| used | table | components/data-table/data-table.tsx and the `table` block: installed (Radix) |
| used | utils | every component: cn() from the `cn` package |
| applicable-alternative | chart | injects a <style> element (CSP); no page draws a chart |
| not-applicable | scroll-area | removed: every scrolling region uses the browser's own scrollbar in the theme's colours |
| not-applicable | alert-dialog | removed: every confirmation is a host decision (a VS Code modal or an approval page); the Webview never asks twice |
| not-applicable | avatar | removed: the host sends no images (Telegram accounts have names only; no network image loads in the CSP) |
| not-applicable | breadcrumb | removed: the pages are flat (tools and data are `tabs`); a trail would repeat the page title |
| used (local variant) | button-group | components/ui/button-group.tsx: adjacent related actions and dirty-form Save / Cancel; risky/disabled actions stay separate |
| not-applicable | context-menu | removed: no action lives only behind a right click; row actions are visible buttons or a menu button |
| not-applicable | hover-card | removed: no preview content exists to show on hover; tooltips carry the only hover text |
| not-applicable | pagination | removed: the table pager (components/data-table/data-table-pagination.tsx) serves; the host pages nothing else |
| not-applicable | sheet | removed: details open in place (split, disclosure); there is no off-canvas panel |
| not-applicable | kbd | removed: no page documents a keyboard shortcut |
| not-applicable | calendar | removed with the vendored date filter: the host sends no date columns to filter |
| not-applicable | slider | removed with the vendored slider filter: the host sends no numeric columns to range-filter |
| not-applicable | aspect-ratio | no media |
| not-applicable | carousel | no carousel |
| not-applicable | drawer | vaul gesture drawer; `sheet` serves |
| not-applicable | form | react-hook-form wrapper; forms are host-described (`form` block) |
| not-applicable | input-otp | pairing codes are copied, not typed |
| not-applicable | menubar | no menubar |
| not-applicable | navigation-menu | no mega-menu |
| not-applicable | sidebar | the Control Center has its own container-query navigation |
| not-applicable | sonner | needs next-themes; the page announces through its own live region |
| not-applicable | native-select | `select` (Radix) is used |
| not-applicable | attachment, bubble, message-scroller, questionnaire, marker, trace, code-block, message | chat/agent-UI primitive for conversation apps; CodeMCP renders host blocks |
| not-applicable | accordion-example, alert-example, alert-dialog-example, aspect-ratio-example, avatar-example, badge-example, breadcrumb-example, button-example, button-group-example, calendar-example, card-example, carousel-example, chart-example, checkbox-example, … (+54) | example of a catalogue item |
| not-applicable | preview, preview-02, preview-03, login-01, login-02, login-03, login-04, login-05, signup-01, signup-02, signup-03, signup-04, signup-05, dashboard-01, … (+16) | application/auth demo layout, not a component |
| not-applicable | use-mobile | viewport hook; layout uses container queries |
| not-applicable | use-highlighted-code | shiki highlighting hook; the host sends plain text |
| not-applicable | font-geist, font-inter, font-noto-sans, font-nunito-sans, font-figtree, font-roboto, font-raleway, font-dm-sans, font-public-sans, font-outfit, font-oxanium, font-manrope, font-space-grotesk, font-montserrat, … (+38) | web font file: the Webview uses the editor font and never loads fonts at run time |
| blocked | combobox | imports @base-ui (forbidden); `command` + `popover` cover it |

## @diceui

| Status | Items | Where used / reason |
| --- | --- | --- |
| used | faceted | DiceTables tables: used by DiceTables (src/components/ui/faceted.tsx, `@base-ui` utilities replaced by src/lib/headless.ts) |
| applicable-alternative | checkbox-group, circular-progress, combobox, gauge, listbox, stat, status, tags-input | clean Radix source; a shadcn/native control or an existing block already covers the host feature |
| not-applicable | avatar-group, color-swatch, mask-input, mention, presentation, segmented-input, stack | no feature in the Control Center needs it (editor, media, file, scheduling or marketing widget) |
| not-applicable | action-bar-demo, action-bar-position-demo, angle-slider-demo, angle-slider-controlled-demo, angle-slider-range-demo, angle-slider-themes-demo, angle-slider-form-demo, avatar-group-demo, avatar-group-truncation-demo, avatar-group-rtl-demo, avatar-group-icons-demo, avatar-group-custom-overflow-demo, badge-overflow-demo, badge-overflow-multiline-demo, … (+201) | example/demo of a catalogue item |
| not-applicable | utils, compose-refs, direction-provider, hitbox, pending, presence, presentation-zoom-select, skip-nav, form | internal helper, pulled in by the items that need it |
| blocked | action-bar, angle-slider, badge-overflow, banner, color-picker, command-stack, compare-slider, cropper, editable, file-upload, fps, kanban, key-value, marquee, masonry, media-player, phone-input, relative-time-card, responsive-dialog, scroller, scroll-spy, selection-toolbar, sortable, speed-dial, stepper, swap, query-builder, rating, timeline, time-picker, tour, client-only, portal, visually-hidden, visually-hidden-input | imports @base-ui (forbidden) |
| blocked | editor | imports @base-ui (forbidden); contains remote URLs |
| blocked | qr-code | imports @base-ui (forbidden); injects HTML/a <style> element (CSP) |

## @reui

| Status | Items | Where used / reason |
| --- | --- | --- |
| used | timeline | webview/control-center/timeline-block.tsx (`timeline` block): Activity page, call details, Timeline tab: adopted |
| applicable-alternative | alert, badge, code-block, code-block-highlight, data-grid-cell-selection, data-grid-column-filter, data-grid-column-header, data-grid-column-visibility, data-grid-pagination, data-grid-table, data-grid-table-dnd, data-grid-table-dnd-rows, data-grid-table-virtual, date-selector, … (+2) | duplicates a shadcn item already installed, or the Dice UI data table owns this surface |
| not-applicable | cascader-async, cascader-context, cascader-i18n, cascader-lib, cascader-types, cascader-virtual, color-picker, data-grid-i18n, event-calendar, event-calendar-agenda-view, event-calendar-content, event-calendar-dnd, event-calendar-event, event-calendar-i18n, … (+40) | no feature in the Control Center needs it (calendar, gantt, kanban, picker or form widget; filters are host-defined) |
| blocked | autocomplete, cascader, cascader-columns, cascader-footer, cascader-item, cascader-nav, data-grid, data-grid-scroll-area | imports @base-ui (forbidden) |
| blocked | emoji-picker | performs network requests; contains remote URLs |
| blocked | number-field | imports @base-ui (forbidden); contains remote URLs |
| blocked | signature-pad | contains remote URLs |

## @dashboardcn

| Status | Items | Where used / reason |
| --- | --- | --- |
| applicable-alternative | format, distribution-bar | removed: no page draws a share of a whole |
| applicable-alternative | sparkline, kpi-card, bar-list, trend-chart, bar-chart, data-table, delta-badge, metric-value, radial-gauge, donut-chart, segmented-meter, period-tabs, metric-list, tick-bar, … (+5) | needs period-over-period numbers or a series the host does not send today |
| not-applicable | funnel-chart, activity-heatmap, composed-chart, dot-plot, activity-rings, heatmap-chart, radar-chart, scatter-chart, sankey-chart, balance-chart-card, status-gauge-card, ring-kpi-card, tick-kpi-card, allocation-card, … (+18) | analytics product demo; the host composes its own blocks |
| blocked | skill | contains remote URLs |

## @localmode

| Status | Items | Where used / reason |
| --- | --- | --- |
| used | ui/conversation/system-notice-banner | webview/control-center/blocks.tsx (`banner` blocks without an action or an error): every page: adopted |
| applicable-alternative | ui/conversation/tool, ui/conversation/task, ui/conversation/agent-step-timeline, ui/conversation/tool-approval, ui/local-first/network-badge, ui/local-first/provider-fallback-badge, ui/local-first/provider-badge, ui/results/confidence-score-badge, ui/results/error-alert, ui/security-privacy/lock-status-badge, ui/devtools/inference-queue-monitor, ui/devtools/event-log-viewer | status/inspection patterns that a host-side block already renders |
| not-applicable | ui/lib/utils, ui/lib/use-environment, ui/local-first/device-badge, ui/artifacts/artifact, ui/artifacts/data-table-artifact, ui/artifacts/chart-artifact, ui/artifacts/code-diff-viewer, ui/audio/waveform-activity-bars, ui/audio/voice-picker, ui/audio/streaming-speech-panel, ui/audio/voice-comparison-panel, ui/audio/transcribed-note-card, ui/audio/voice-orb, ui/audio/voice-button, … (+109) | on-device AI surface (audio, vision, chat, model or vector tools); CodeMCP has no such feature |
| blocked | ui/lib/browser-utils | performs network requests |
| blocked | ui/conversation/loader, ui/conversation/source-citation-list, ui/media-vision/image-processing-overlay, ui/media-vision/image-result-gallery, ui/results/redacted-text-display | injects a <style> element (CSP) |
| blocked | ui/conversation/code-block | injects HTML/a <style> element (CSP) |
| blocked | ui/blocks/chat | uses eval/new Function; needs Next.js; contains remote URLs |
| blocked | ui/blocks/agents/research-agent | uses eval/new Function |
| blocked | ui/blocks/device/gguf-explorer, ui/blocks/knowledge/semantic-search | contains remote URLs |

## @evilcharts

| Status | Items | Where used / reason |
| --- | --- | --- |
| applicable-alternative | recharts-chart, recharts-tooltip, recharts-legend, recharts-background, recharts-pie-chart, recharts-dot, recharts-brush, recharts-area-chart, recharts-line-chart, recharts-bar-chart, recharts-radial-chart | no page draws a chart, and Recharts adds about 400 KB to a script loaded at every opening; if one is needed, load it only for that page |
| not-applicable | echarts-chart, echarts-tooltip, echarts-legend, echarts-dot, echarts-brush, recharts-composed-chart, recharts-radar-chart, recharts-sankey-chart, recharts-heatmap-chart | chart variant or demo (`ex-*` block) of the same engine |
| not-applicable | ex-hover-highlight-echarts-area-chart, ex-echarts-area-chart, ex-svg-renderer-echarts-area-chart, ex-brush-echarts-area-chart, ex-buffer-echarts-area-chart, ex-hover-reveal-echarts-area-chart, ex-animated-dashed-stroke-echarts-area-chart, ex-bump-curve-type-echarts-area-chart, ex-dashed-stroke-echarts-area-chart, ex-default-type-echarts-area-chart, ex-dotted-area-variant-echarts-area-chart, ex-expanded-type-echarts-area-chart, ex-gradient-area-variant-echarts-area-chart, ex-gradient-colors-echarts-area-chart, … (+259) | example/demo of a catalogue item |
| blocked | echarts-area-chart, echarts-line-chart, echarts-bar-chart, echarts-composed-chart, echarts-radar-chart, echarts-pie-chart, echarts-radial-chart, echarts-sankey-chart, echarts-heatmap-chart | injects HTML/a <style> element (CSP); injects a <style> element (CSP) |

## Hot reload inside the editor

The Webviews can load from a Vite dev server, so a saved edit shows in the open tab without reloading it, with the real host, data and theme:

```sh
pnpm dev:webview                      # strict port 5173
pnpm build:ts                         # once: the host code still comes from dist/extension.js
CODEMCP_WEBVIEW_DEV=http://127.0.0.1:5173 code --extensionDevelopmentPath=<repo>/extensions/codemcp   # PowerShell: $env:CODEMCP_WEBVIEW_DEV=...
```

The Control Center and the decision pages then load their scripts and styles from the dev server (`ui/webview-dev.ts`); React Fast Refresh applies component edits in place, other edits reload the page. It is on only for a non-Production extension (an Extension Development Host) and only for a plain `http://127.0.0.1|localhost|[::1]:<port>` origin; the CSP names that one origin and nothing else, and the log says `webview dev server: pages load from ...` when it is on. Edits to host code (`src/ui/**/*.ts`) need `pnpm build:ts` and a window reload as before. A shipped package never uses it.
