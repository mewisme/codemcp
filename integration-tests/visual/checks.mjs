// What a screenshot cannot prove, measured in the page. Every probe is an expression evaluated in the webview and returns a list
// of problems (empty when fine), so ui-review.mjs and dr3.mjs report them the same way.

/** Nothing wider than the page (unless the page's own scroller holds it), no squeezed button label, switches centred, no leftover icon font. */
export const GEOMETRY = `(() => {
  const out = [];
  const doc = document.scrollingElement;
  const view = doc.clientWidth;
  if (view >= 640 && doc.scrollWidth > view + 1) out.push('page overflow ' + doc.scrollWidth + '>' + view);
  if (document.querySelector('.codicon')) out.push('codicon element');
  for (const i of document.querySelectorAll('[data-icon="circle-small"]')) out.push('unmapped icon near ' + (i.closest('li, button, div')?.textContent ?? '').trim().slice(0, 30));
  const visible = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden' && !e.closest('.cc-tab-ruler, .cc-header');
  for (const b of document.querySelectorAll('[data-slot="button"]')) {
    if (!visible(b)) continue;
    for (const s of b.querySelectorAll(':scope > span')) if (s.scrollWidth > s.clientWidth + 1 && getComputedStyle(s).overflow !== 'visible') out.push('clipped button ' + s.textContent.trim().slice(0, 40));
    const r = b.getBoundingClientRect();
    if (view >= 640 && r.right > view + 1) out.push('button past the edge ' + (b.textContent.trim() || b.getAttribute('aria-label') || '').slice(0, 40));
  }
  for (const sw of document.querySelectorAll('[data-slot="switch"]')) {
    if (!visible(sw)) continue;
    const row = sw.closest('.cc-field-row, .cc-row');
    const title = row?.querySelector('.cc-setting-label-line, .cc-row-title');
    if (!title) continue;
    const a = sw.getBoundingClientRect(), t = title.getBoundingClientRect();
    const copy = sw.closest('.cc-row')?.querySelector('.cc-row-copy')?.getBoundingClientRect() ?? t;
    const off = Math.abs((a.top + a.bottom) / 2 - (copy.top + copy.bottom) / 2);
    if (off > 3) out.push('switch off centre by ' + Math.round(off) + 'px: ' + title.textContent.trim().slice(0, 40));
  }
  for (const row of document.querySelectorAll('.cc-row[data-selected]')) {
    const list = row.parentElement.getBoundingClientRect(), r = row.getBoundingClientRect();
    if (Math.abs(r.left - list.left) > 2 || Math.abs(r.right - list.right) > 2) out.push('selection does not fill its list');
  }
  return [...new Set(out)];
})()`;

/** Toolbars: text and icon buttons 30px high, 16px icons, no overlapping neighbours, menu-like rows not wrapping. */
export const TOOLBARS = `(() => {
  const out = [];
  const shown = (e) => e.getBoundingClientRect().width > 0 && getComputedStyle(e).visibility !== 'hidden' && !e.closest('.cc-tab-ruler');
  for (const bar of document.querySelectorAll('.cc-page-actions, .cc-button-group, [role="toolbar"], .cc-form-actions')) {
    if (!shown(bar)) continue;
    const buttons = [...bar.querySelectorAll('button, a[data-slot="button"]')].filter(shown);
    for (const b of buttons) {
      const h = b.getBoundingClientRect().height, name = (b.textContent.trim() || b.getAttribute('aria-label') || '').slice(0, 30);
      if (Math.abs(h - 30) > 1) out.push('toolbar button ' + Math.round(h) + 'px high: ' + name);
      for (const i of b.querySelectorAll('[data-icon]')) { const r = i.getBoundingClientRect(); if (r.width && Math.abs(r.width - 16) > 1) out.push('icon ' + Math.round(r.width) + 'px in ' + name); }
    }
    for (let i = 0; i < buttons.length; i++) for (let j = i + 1; j < buttons.length; j++) {
      const a = buttons[i].getBoundingClientRect(), b = buttons[j].getBoundingClientRect();
      const x = Math.min(a.right, b.right) - Math.max(a.left, b.left), y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (x > 1.5 && y > 1.5) out.push('buttons overlap: ' + buttons[i].textContent.trim().slice(0, 20) + ' / ' + buttons[j].textContent.trim().slice(0, 20));
    }
  }
  return [...new Set(out)];
})()`;

/**
 * Horizontal scroll containment. Below 640px the page content keeps its 640px floor inside exactly one horizontal scroller
 * (no nesting); from 640px up nothing scrolls sideways and the content column is at most 1440px, centred. Overlays, code blocks,
 * tables with their own documented sideways scroll (\`pre\`, \`[data-scroll-x]\`) do not count.
 */
export const CONTAINMENT = `(() => {
  const out = [];
  const overlay = (e) => !!e.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="popover-content"], pre, [data-scroll-x], .cc-tabs');
  const doc = document.scrollingElement;
  const scrollers = [...document.querySelectorAll('html, body, body *')].filter((e) => {
    if (overlay(e)) return false;
    // With \`html\` left visible the body's overflow is the viewport's own: the document scroller already counts it.
    if (e === document.body && getComputedStyle(document.documentElement).overflowX === 'visible') return false;
    // A whole-pixel overflow of the page itself counts; boxes inside it get one pixel of rounding.
    if (e.scrollWidth <= e.clientWidth + (e === doc ? 0 : 1) || e.clientWidth < 40) return false;
    const o = getComputedStyle(e).overflowX;
    return e === doc ? o !== 'hidden' : /(auto|scroll)/.test(o);
  });
  const name = (e) => e.tagName.toLowerCase() + (e.className && typeof e.className === 'string' ? '.' + e.className.trim().split(/\\s+/)[0] : '');
  // The floor counts the whole view; the room a page reserves for its vertical scrollbar comes off it.
  const view = innerWidth;
  const floor = 640 - Math.round(innerWidth - document.body.getBoundingClientRect().width);
  if (view < 640) {
    if (scrollers.length !== 1) out.push('below 640 expected one horizontal scroller, found ' + scrollers.length + ': ' + scrollers.map(name).join(', '));
    else if (scrollers[0].scrollWidth < floor - 1) out.push('the content is narrower than its ' + floor + 'px floor: ' + scrollers[0].scrollWidth);
  } else {
    if (scrollers.length) out.push('sideways scroll at ' + view + 'px: ' + scrollers.map(name).join(', '));
    const main = document.querySelector('.cc-content') ?? document.querySelector('main');
    if (main) {
      const r = main.getBoundingClientRect();
      if (r.width > 1441) out.push('content ' + Math.round(r.width) + 'px wide, over the 1440px maximum');
      if (innerWidth > 1440 && Math.abs(r.left - (innerWidth - r.right)) > 20) out.push('content not centred: ' + Math.round(r.left) + ' / ' + Math.round(innerWidth - r.right));
    }
  }
  return out;
})()`;

/**
 * The master/detail rule of the split: below 860px of page width the details sit directly after the selected row, inside the
 * list, or take its place under a Back button (a split that has one); from 860px both panes stand side by side with a resize
 * handle. Returns { region, problems, open, instead, selected }; `instead` is true while the details stand in for the list.
 */
export const SPLIT = `(() => {
  const split = document.querySelector('.cc-split');
  if (!split) return { region: 0, open: false, instead: false, problems: ['no split on this page'] };
  // The threshold is the page width (the content column's border box), not the split's own width.
  const region = Math.round((document.querySelector('.cc-content') ?? split).getBoundingClientRect().width);
  const problems = [];
  const detail = [...split.querySelectorAll('[data-detail]')].find((e) => e.getBoundingClientRect().height > 0);
  const handle = [...split.querySelectorAll('[role="separator"]')].find((e) => e.getBoundingClientRect().width > 0);
  const selected = [...split.querySelectorAll('[data-selected]')].find((e) => e.getBoundingClientRect().height > 0);
  const back = [...split.querySelectorAll('[data-split-back]')].find((e) => e.getBoundingClientRect().height > 0);
  if (region >= 860) {
    if (back) problems.push('a Back button beside the list at ' + region + 'px');
    // The list has the whole width until something is open.
    if (detail && !handle) problems.push('no resize handle at ' + region + 'px');
    if (detail && selected && detail.getBoundingClientRect().left < selected.getBoundingClientRect().right - 2) problems.push('details are not beside the list at ' + region + 'px');
  } else {
    if (handle) problems.push('side-by-side split at ' + region + 'px, under 860');
    if (back) {
      if (selected) problems.push('the list and the details that replace it are both shown');
      if (!detail) problems.push('a Back button without details');
      else if (detail.getBoundingClientRect().top < back.getBoundingClientRect().bottom - 2) problems.push('the details do not follow the Back button');
    } else if (detail && !selected) problems.push('details shown with no selected row (the list was replaced or the details were appended after it)');
    if (detail && selected) {
      const s = selected.getBoundingClientRect(), d = detail.getBoundingClientRect();
      if (d.top < s.bottom - 2 || d.top - s.bottom > 48) problems.push('details do not follow the selected row: gap ' + Math.round(d.top - s.bottom));
      const next = [...split.querySelectorAll('.cc-row, [data-slot="table-row"], tr')].find((e) => e !== selected && !detail.contains(e) && !e.contains(detail) && e.getBoundingClientRect().height > 0 && e.getBoundingClientRect().top > s.bottom + 2);
      if (next && next.getBoundingClientRect().top < d.bottom - 2) problems.push('a later row sits above the end of the details (they overlap or are appended after the list)');
    }
  }
  // While the details stand in for the list, its selected row is hidden but still says what is open.
  const row = selected ?? (back ? split.querySelector('[data-selected]') : null);
  const key = row?.querySelector('[data-key]')?.getAttribute('data-key') ?? row?.getAttribute('data-key') ?? row?.textContent?.trim().slice(0, 60) ?? '';
  return { region, open: !!detail, instead: !!back, selected: key, problems };
})()`;

/** Every open menu, listbox, popover and dialog: inside the viewport with 8px to spare; menus 224–360px wide. */
export const POPUPS = `(() => {
  const out = [];
  const found = [];
  for (const e of document.querySelectorAll('[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"], [data-slot="popover-content"]')) {
    const r = e.getBoundingClientRect();
    if (r.width === 0 || getComputedStyle(e).visibility === 'hidden') continue;
    const kind = e.getAttribute('role') ?? 'popover';
    const name = kind + ' ' + (e.getAttribute('aria-label') || e.textContent.trim().slice(0, 24));
    found.push(name);
    const inset = kind === 'dialog' || kind === 'alertdialog' ? 0 : 7;
    if (r.left < inset || r.top < inset || r.right > innerWidth - inset || r.bottom > innerHeight - inset) out.push(name + ' leaves the viewport: ' + [r.left, r.top, r.right, r.bottom].map(Math.round).join(','));
    if (kind === 'menu' && innerWidth >= 400 && (r.width < 223 || r.width > 361)) out.push(name + ' is ' + Math.round(r.width) + 'px wide (224-360)');
    for (const b of e.querySelectorAll('button, [role="menuitem"], [role="option"]')) {
      const c = b.getBoundingClientRect();
      if (c.width && e.scrollWidth <= e.clientWidth + 1 && (c.right > r.right + 1 || c.left < r.left - 1)) out.push(name + ': clipped item ' + b.textContent.trim().slice(0, 24));
    }
  }
  return { found, problems: [...new Set(out)] };
})()`;

/**
 * The focused element: a visible indicator of its own or of the wrapper that stands for it (a search field), exactly one, and not
 * cut off by the viewport or a clipping ancestor.
 */
export const FOCUS = `(() => {
  const e = document.activeElement;
  if (!e || e === document.body || e === document.documentElement) return null;
  const draws = (s) => { const outline = s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 1; const shadow = s.boxShadow !== 'none' && /px/.test(s.boxShadow); return outline ? Math.max(0.1, parseFloat(s.outlineWidth) + parseFloat(s.outlineOffset)) : shadow ? 2 : 0; };
  // A row's press target draws its ring on a pseudo-element stretched over the row.
  const ring = (n) => { const after = getComputedStyle(n, '::after'); if (after.content !== 'none' && draws(after)) return draws(after); const s = getComputedStyle(n); const outline = s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 1; const shadow = s.boxShadow !== 'none' && /px/.test(s.boxShadow); return outline ? Math.max(0.1, parseFloat(s.outlineWidth) + parseFloat(s.outlineOffset)) : shadow ? 2 : 0; };
  const chain = [e, e.parentElement, e.parentElement?.parentElement, e.parentElement?.parentElement?.parentElement].filter(Boolean);
  const rings = chain.filter((n) => ring(n) > 0);
  const id = (n) => n.tagName.toLowerCase() + (n.getAttribute('data-key') ? '[' + n.getAttribute('data-key') + ']' : '') + ' ' + (n.getAttribute('aria-label') || n.textContent.trim()).slice(0, 30);
  const problems = [];
  if (!rings.length) problems.push('no visible focus: ' + id(e));
  if (rings.length > 1 && rings.slice(1).some((n) => n.matches(':focus-within') && getComputedStyle(n).outlineStyle !== 'none')) problems.push('two focus outlines: ' + id(e));
  const target = rings[0] ?? e;
  // An inset ring (negative offset) on a pseudo-element grows nothing.
  const own = getComputedStyle(target);
  const grow = own.outlineStyle === 'none' && getComputedStyle(target, '::after').content !== 'none' ? 0 : ring(target);
  const r = target.getBoundingClientRect();
  const box = { l: r.left - grow, t: r.top - grow, r: r.right + grow, b: r.bottom + grow };
  if (r.width === 0 || r.height === 0) problems.push('focus on an invisible element: ' + id(e));
  // A control taller than the viewport (a resize handle beside a long page) cannot be wholly on screen.
  if (r.height <= innerHeight && (box.l < -1 || box.r > innerWidth + 1 || box.t < -1 || box.b > innerHeight + 1)) problems.push('focus outline outside the viewport: ' + id(e));
  for (let n = target.parentElement; n && n !== document.body; n = n.parentElement) {
    const s = getComputedStyle(n);
    if (s.overflow === 'visible') continue;
    const c = n.getBoundingClientRect();
    if (box.l < c.left - 1 || box.r > c.right + 1 || box.t < c.top - 1 || box.b > c.bottom + 1) { problems.push('focus outline clipped by ' + id(n).slice(0, 40) + ': ' + id(e)); break; }
  }
  return { id: id(e), problems };
})()`;

/** CSP violations raised since the probe went in (the page stays one document across routes). */
export const CSP = `(() => { if (!window.__csp) { window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => window.__csp.push('CSP ' + e.violatedDirective + ' ' + e.blockedURI)); } return window.__csp.splice(0); })()`;
