// DR4 geometry probes: expressions evaluated in a webview page, each returning a list of problems (empty when fine). Page overflow
// and the 640 floor are checks.mjs's GEOMETRY and CONTAINMENT.

const SHARED = `
  const shown = (e) => !!e && e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0 && getComputedStyle(e).visibility !== 'hidden';
  const inOverlay = (e) => !!e.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [data-slot="popover-content"], .cc-header, .cc-tab-ruler');
  const name = (e) => (e.getAttribute('data-key') || e.getAttribute('aria-label') || e.textContent.trim().replace(/\\s+/g, ' ')).slice(0, 36);
  const cls = (e) => e.tagName.toLowerCase() + (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\\s+/)[0] : '');
`;

/** Cards, notices, sections and row lists take the whole width of their parent's content box (unless they sit beside a sibling). */
export const FILL = `(() => {
  ${SHARED}
  const out = [];
  for (const e of document.querySelectorAll('.cc-card, .cc-alert, .cc-summary, .cc-toolbar, .cc-settings-section, .cc-settings-card, ul.cc-rows, ul.cc-list:not(.cc-list-tiles), main form, .cc-field-row')) {
    if (!shown(e) || inOverlay(e)) continue;
    let p = e.parentElement;
    while (p && getComputedStyle(p).display === 'contents') p = p.parentElement;
    if (!p) continue;
    const r = e.getBoundingClientRect();
    const beside = [...p.children].some((s) => { if (s === e || !shown(s)) return false; const o = s.getBoundingClientRect(); return Math.min(o.bottom, r.bottom) - Math.max(o.top, r.top) > 2 && (o.left >= r.right - 1 || o.right <= r.left + 1); });
    if (beside) continue;
    const s = getComputedStyle(p);
    const inner = p.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    const m = getComputedStyle(e);
    const own = r.width + Math.max(0, parseFloat(m.marginLeft)) + Math.max(0, parseFloat(m.marginRight));
    if (inner - own > 2) out.push(cls(e) + ' is ' + Math.round(r.width) + 'px in a ' + Math.round(inner) + 'px parent: ' + name(e));
  }
  return [...new Set(out)];
})()`;

/**
 * Comparable rows of one group: status icons on one vertical axis, actions flush right (before a reserved chevron slot), chevrons
 * on one axis and not stranded far from the widest status.
 */
export const ROWS = `(() => {
  ${SHARED}
  const out = [];
  const mid = (e) => { const r = e.getBoundingClientRect(); return r.left + r.width / 2; };
  const spread = (xs) => (xs.length ? Math.max(...xs) - Math.min(...xs) : 0);
  // Trailing tracks are shared by the sibling groups of a page column (see AXIS), so a group may hold them empty.
  const column = (e) => e.closest('[data-detail], [data-slot="resizable-panel"], .cc-split > *, .cc-content') ?? document.body;
  const holds = (group, selector) => [...column(group).querySelectorAll(selector)].some(shown);
  // Status tracks are shared too: only a gap behind the column's widest status is dead space.
  const columnGaps = new Map();
  for (const group of document.querySelectorAll('ul.cc-rows, ul.cc-list:not(.cc-list-tiles)')) {
    if (!shown(group) || inOverlay(group)) continue;
    // Direct rows only: an inline detail nests its own list inside an item of this one.
    const rows = [...group.children].map((li) => (li.matches('.cc-row, [data-slot="item"]') ? li : li.querySelector(':scope > .cc-row, :scope > [data-slot="item"]'))).filter((r) => shown(r) && !r.closest('.cc-action-card'));
    if (!rows.length) continue;
    const label = name(rows[0]);
    const icons = [], chevrons = [], ends = [];
    const gaps = columnGaps.get(column(group)) ?? [];
    columnGaps.set(column(group), gaps);
    // Action and chevron tracks are reserved: a row with an empty cell is not short of anything.
    const hasChevron = holds(group, '.cc-row-chevron');
    const hasActions = holds(group, '.cc-row-end, .cc-list [data-slot="item-actions"]');
    for (const row of rows) {
      const status = row.querySelector('.cc-row-status, .cc-item-status');
      const end = row.querySelector('.cc-row-end, [data-slot="item-actions"]');
      const chevron = row.querySelector('.cc-row-chevron');
      const s = getComputedStyle(row);
      const right = row.getBoundingClientRect().right - parseFloat(s.paddingRight) - parseFloat(s.borderRightWidth);
      if (shown(status)) {
        const icon = status.querySelector('svg, [data-icon]');
        if (shown(icon)) icons.push(mid(icon));
      }
      if (shown(chevron)) {
        chevrons.push(mid(chevron));
        if (shown(status) && !hasActions && getComputedStyle(status).gridRowStart !== '2') {
          const content = Math.max(...[...status.querySelectorAll('*')].filter(shown).map((x) => x.getBoundingClientRect().right), 0);
          if (content) gaps.push({ px: chevron.getBoundingClientRect().left - content, label });
        }
      }
      const trail = [end, chevron].filter(shown).map((x) => x.getBoundingClientRect().right);
      if (trail.length && (!hasChevron || shown(chevron)) && right - Math.max(...trail) > 4) out.push('row end ' + Math.round(right - Math.max(...trail)) + 'px short of the right edge: ' + name(row));
      if (shown(end)) ends.push(end.getBoundingClientRect().right);
    }
    if (spread(icons) > 1.5) out.push('status icons on ' + Math.round(spread(icons)) + 'px different axes in the group of ' + label);
    if (spread(chevrons) > 1.5) out.push('chevrons ' + Math.round(spread(chevrons)) + 'px apart in the group of ' + label);
    if (spread(ends) > 1.5) out.push('actions right edges ' + Math.round(spread(ends)) + 'px apart in the group of ' + label);
  }
  for (const gaps of columnGaps.values()) {
    const least = gaps.sort((a, b) => a.px - b.px)[0];
    if (least && least.px > 48) out.push('dead space of ' + Math.round(least.px) + 'px between status and chevron in the group of ' + least.label);
  }
  return [...new Set(out)];
})()`;

/**
 * One axis per column of the page, across sibling sections and not only within one group: status icons, chevrons and the trailing
 * actions. A split pane, an inline detail, a dialog and the page itself are each their own column.
 */
export const AXIS = `(() => {
  ${SHARED}
  const out = [];
  const columns = new Map();
  const put = (e, kind, x) => {
    const scope = e.closest('[data-detail], [data-slot="resizable-panel"], [role="dialog"], .cc-split > *, .cc-content') ?? document.body;
    const at = columns.get(scope) ?? { status: [], chevron: [], action: [] };
    columns.set(scope, at);
    at[kind].push({ x, who: name(e.closest('.cc-row, [data-slot="item"]') ?? e) });
  };
  for (const row of document.querySelectorAll('.cc-row, .cc-list:not(.cc-list-tiles) [data-slot="item"]')) {
    if (!shown(row) || row.closest('.cc-action-card, [data-slot="popover-content"], [role="menu"]')) continue;
    const icon = row.querySelector('.cc-row-status svg, .cc-row-status [data-icon], .cc-item-status svg, .cc-item-status [data-icon]');
    if (shown(icon)) { const r = icon.getBoundingClientRect(); put(row, 'status', r.left + r.width / 2); }
    const chevron = row.querySelector('.cc-row-chevron');
    if (shown(chevron)) put(row, 'chevron', chevron.getBoundingClientRect().right);
    const end = row.querySelector('.cc-row-end, [data-slot="item-actions"]');
    if (shown(end)) put(row, 'action', end.getBoundingClientRect().right);
  }
  for (const [, column] of columns) for (const [kind, list] of Object.entries(column)) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => a.x - b.x), low = sorted[0], high = sorted[sorted.length - 1];
    if (high.x - low.x > 1.5) out.push(kind + ' ' + Math.round(high.x - low.x) + 'px off axis across the page: "' + low.who + '" at ' + Math.round(low.x) + ', "' + high.who + '" at ' + Math.round(high.x));
  }
  return out;
})()`;

/**
 * Settings and forms: the info button right after the last word of its label (wrapped or not), and a switch row that ends at its
 * switch with no empty track behind it.
 */
export const HELP = `(() => {
  ${SHARED}
  const out = [];
  for (const b of document.querySelectorAll('.cc-setting-info')) {
    if (!shown(b)) continue;
    const label = b.closest('.cc-setting-label-line')?.querySelector('label, [data-slot="field-label"]');
    if (!label) continue;
    const rects = [];
    const walk = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
    for (let t = walk.nextNode(); t; t = walk.nextNode()) {
      if (!t.nodeValue.trim()) continue;
      const range = document.createRange(); range.setStart(t, 0); range.setEnd(t, t.nodeValue.trimEnd().length);
      rects.push(...range.getClientRects());
    }
    const last = rects[rects.length - 1];
    if (!last) continue;
    const r = b.getBoundingClientRect(), gap = r.left - last.right, off = (r.top + r.bottom) / 2 - (last.top + last.bottom) / 2;
    if (gap < -1 || gap > 16 || Math.abs(off) > 6) out.push('info button not after the last word (gap ' + Math.round(gap) + ', ' + Math.round(off) + 'px off the line): ' + name(label));
    if (!b.getAttribute('aria-label')) out.push('info button with no name: ' + name(label));
  }
  for (const row of document.querySelectorAll('.cc-field-row[data-kind="boolean"]')) {
    const controls = row.querySelector(':scope > .cc-field-controls');
    if (!shown(row) || !shown(controls)) continue;
    const s = getComputedStyle(row);
    const slack = row.getBoundingClientRect().right - parseFloat(s.paddingRight) - controls.getBoundingClientRect().right;
    if (slack > 2) out.push('empty track of ' + Math.round(slack) + 'px after the switch: ' + name(row));
  }
  return [...new Set(out)];
})()`;

/** Short copy that wraps while the space beside it stays empty (a ch limit, a fixed track or a reading width on a wrapper). */
export const WRAP = `(() => {
  ${SHARED}
  const out = [];
  // The boxes laid out in a parent: a display:contents wrapper stands for its children.
  const boxes = (p) => [...p.children].flatMap((x) => (getComputedStyle(x).display === 'contents' ? boxes(x) : [x]));
  for (const e of document.querySelectorAll('main .cc-setting-help, main .cc-row-text, main .cc-row-title, main label, main p, main legend')) {
    if (!shown(e) || inOverlay(e) || !e.textContent.trim() || e.textContent.length > 240) continue;
    const range = document.createRange(); range.selectNodeContents(e);
    const lines = new Set([...range.getClientRects()].filter((r) => r.width > 1).map((r) => Math.round(r.top / 8)));
    if (lines.size < 2) continue;
    for (let n = e; n.parentElement && !n.matches('main, .cc-content'); n = n.parentElement) {
      if (getComputedStyle(n).display === 'contents') continue;
      let p = n.parentElement;
      while (p && getComputedStyle(p).display === 'contents') p = p.parentElement;
      if (!p) break;
      const r = n.getBoundingClientRect(), s = getComputedStyle(p);
      const inner = p.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
      const beside = boxes(p).filter((x) => x !== n && shown(x)).map((x) => x.getBoundingClientRect()).filter((o) => Math.min(o.bottom, r.bottom) - Math.max(o.top, r.top) > 2 && (o.left >= r.right - 1 || o.right <= r.left + 1));
      // A row's tracks are shared with its siblings' rows: a cell it leaves empty is reserved, not spare.
      if (n.matches('.cc-row-copy') && p.matches('.cc-row')) continue;
      const spare = inner - r.width - beside.reduce((sum, o) => sum + o.width, 0);
      if (spare > (beside.length ? 96 : 48)) { out.push('wraps with ' + Math.round(spare) + 'px spare in ' + cls(p) + ': ' + name(e)); break; }
    }
  }
  return [...new Set(out)];
})()`;

/** Text cut off with no way to read it, and buttons whose label wrapped onto a second line. */
export const CLIPPING = `(() => {
  ${SHARED}
  const out = [];
  const root = document.querySelector('main') ?? document.body;
  for (const e of root.querySelectorAll('*')) {
    if (!shown(e) || e.closest('pre, [data-scroll-x], .sr-only, .cc-tab-ruler')) continue;
    const s = getComputedStyle(e);
    // A compact sidebar row ellipsises its secondary line on purpose.
    if (e.scrollWidth > e.clientWidth + 1 && e.clientWidth > 1 && s.overflowX !== 'visible' && s.overflowX !== 'auto' && s.overflowX !== 'scroll' && e.textContent.trim() && !e.closest('[title]') && !(s.textOverflow === 'ellipsis' && e.closest('.sb-sub'))) out.push('clipped text in ' + cls(e) + ': ' + name(e));
  }
  for (const b of root.querySelectorAll('[data-slot="button"], .sb-btn, .sb-inline, .sb-link')) {
    if (!shown(b)) continue;
    const walk = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
    const tops = [];
    for (let t = walk.nextNode(); t; t = walk.nextNode()) {
      if (!t.nodeValue.trim()) continue;
      const range = document.createRange(); range.selectNodeContents(t);
      for (const r of range.getClientRects()) tops.push(r.top);
    }
    if (tops.length > 1 && Math.max(...tops) - Math.min(...tops) > 8) out.push('wrapped button label: ' + name(b));
  }
  return [...new Set(out)];
})()`;

/** The sidebar follows its own width: no 480px cap, sections and rows as wide as the view, nothing past its edge, trails aligned. */
export const SIDEBAR = `(() => {
  ${SHARED}
  const out = [];
  const sb = document.querySelector('.sb');
  if (!sb) return ['no sidebar view'];
  const view = document.documentElement.clientWidth;
  const r = sb.getBoundingClientRect();
  if (view - r.width > 2) out.push('sidebar is ' + Math.round(r.width) + 'px in a ' + view + 'px view');
  if (document.scrollingElement.scrollWidth > view + 1) out.push('sideways scroll: ' + document.scrollingElement.scrollWidth + '>' + view);
  const trails = [];
  for (const part of sb.querySelectorAll('.sb-header, .sb-section, .sb-head, .sb-row')) {
    if (!shown(part)) continue;
    const b = part.getBoundingClientRect();
    if (b.right > view + 1) out.push(cls(part) + ' past the edge: ' + name(part));
    if (view - b.width > 40) out.push(cls(part) + ' only ' + Math.round(b.width) + 'px of ' + view + ': ' + name(part));
  }
  for (const t of sb.querySelectorAll('.sb-row .sb-trail')) {
    // A row whose block button sits beside its text ends at that button, not at the trail.
    const block = t.parentElement.querySelector('.sb-block');
    if (shown(t) && !(shown(block) && block.getBoundingClientRect().top < t.getBoundingClientRect().bottom)) trails.push(t.getBoundingClientRect().right);
  }
  if (trails.length && Math.max(...trails) - Math.min(...trails) > 1.5) out.push('row trails ' + Math.round(Math.max(...trails) - Math.min(...trails)) + 'px apart');
  return [...new Set(out)];
})()`;

/** The activity panel: inside the viewport, scrollable when taller, each connection on its own row. */
export const ACTIVITY = `(() => {
  const panel = document.querySelector('.cc-activity');
  if (!panel) return ['no activity panel'];
  const out = [];
  const r = panel.getBoundingClientRect();
  if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) out.push('panel leaves the viewport: ' + [r.left, r.top, r.right, r.bottom].map(Math.round).join(','));
  if (panel.scrollWidth > panel.clientWidth + 1) out.push('panel scrolls sideways');
  if (panel.scrollHeight > panel.clientHeight + 1 && !/(auto|scroll)/.test(getComputedStyle(panel).overflowY) && ![...panel.querySelectorAll('*')].some((e) => /(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight)) out.push('panel content is cut off and cannot scroll');
  const rows = [...panel.querySelectorAll('[data-key^="activity"]')].filter((e) => e.matches('button') && !/close|activate|activity-link/.test(e.dataset.key));
  const channels = { local: /local|cục bộ/i, openai: /openai/i, named: /named|cố định|đặt tên/i, quick: /quick|nhanh|tạm/i };
  for (const [id, re] of Object.entries(channels)) if (!rows.some((row) => re.test(row.querySelector('.cc-activity-label')?.textContent ?? row.textContent) || re.test(row.dataset.key))) out.push('no row for the ' + id + ' connection');
  for (const row of rows) { const hit = Object.values(channels).filter((re) => re.test(row.textContent)).length; if (hit > 2) out.push('one row joins several connections: ' + row.textContent.trim().slice(0, 60)); }
  return out;
})()`;
