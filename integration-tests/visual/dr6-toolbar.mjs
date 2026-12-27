// DR6 search toolbars (Activity, Capabilities tools): wide, one row with the search first and the actions at the right;
// narrow, the search on its own full-width row below; no visible label, a placeholder and an accessible name.
// usage: node integration-tests/visual/dr6-toolbar.mjs --out <dir> [--locale en|vi] [--theme dark]
import { center, clearWebviewSize, close, LOCALE, openWindow, setWebviewSize, sleep, start, step, t, THEME, webviewRect, withCC } from "./dr6-kit.mjs";

const log = start("toolbar");
const ed = await openWindow();
const cc = (expr) => withCC(ed, (p) => p.eval(expr));

async function capabilitiesTools() {
  await center(ed, "capabilities");
  const ok = await cc(`(() => { const b = [...document.querySelectorAll('[role=tab]')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(t("capabilities.tab.tools"))})); if (!b) return false; for (const type of ['mousedown', 'mouseup', 'click']) b.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 })); return true; })()`);
  if (!ok) throw new Error("no tools tab");
  await sleep(1500);
}

/** The bar's box, its search box, the other items (filters, pickers, actions) and the input's naming. */
const MEASURE = `(() => {
  const bar = document.querySelector('main .cc-filterbar .cc-toolbar');
  if (!bar) return null;
  const rect = (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width }; };
  const search = bar.querySelector(':scope > .cc-filterbar-search'), input = search.querySelector('input');
  const others = [...bar.children].filter((e) => e !== search && e.getBoundingClientRect().width > 0);
  const end = bar.querySelector(':scope > .cc-toolbar-end');
  return { bar: rect(bar), search: rect(search), others: others.map(rect), end: end ? rect(end) : null,
    name: input.getAttribute('aria-label'), placeholder: input.placeholder, labels: input.labels.length };
})()`;

/** One row: every other item overlaps the search vertically. */
const oneRow = (g) => g.others.every((o) => o.top < g.search.bottom && o.bottom > g.search.top);
const wide = (g) => oneRow(g) && g.others.every((o) => o.left >= g.search.right - 1) && Math.abs(g.search.left - g.bar.left) <= 1
  && (g.end === null || Math.abs(g.end.right - g.bar.right) <= 1);
const narrow = (g) => Math.abs(g.search.width - g.bar.width) <= 2 && g.others.every((o) => g.search.top >= o.bottom - 1);

async function check(name, open) {
  await step(ed, log, name, async () => {
    await open();
    for (const [width, layout, holds] of [[1440, "one row", wide], [640, "search below", narrow]]) {
      await setWebviewSize(ed, width, 900);
      await sleep(600);
      const g = await cc(MEASURE);
      log.check(`${name} ${width}: ${layout}`, g !== null && holds(g), g);
      if (g) log.check(`${name} ${width}: named, placeholder, no visible label`, !!g.name && !!g.placeholder && g.labels === 0, g);
      await log.shot(ed, `toolbar-${name}__${LOCALE}__${THEME}__${width}`, await webviewRect(ed));
    }
    await clearWebviewSize(ed);
  });
}

try {
  await check("activity", () => center(ed, "tools.activity"));
  await check("capabilities-tools", capabilitiesTools);
} finally {
  await close(ed);
  log.done();
}
