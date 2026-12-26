// DR5 layout probes in one window per locale: every editor and changed Control Center page at the boundary widths, then the
// four themes. Measures the real frames; also reports the custom editor tab title. No screenshots unless something fails.
// usage: node integration-tests/visual/dr5-geometry.mjs --out <dir> --locale en|vi [--kinds a,b] [--routes a,b]
//        [--themes dark,light,hc,hcLight] [--version 1.151.1] [--vsix <file>]
import { key, setTheme, setWebviewSize, clearWebviewSize, sleep, withCC, navTo } from "./harness.mjs";
import { command, arg, close, closeAll, fill, KINDS, list, openEditor, openWindow, prepare, report, tabs, withForm } from "./dr5-kit.mjs";

const OUT = arg("--out");
if (!OUT) throw new Error("--out is required");
const LOCALE = arg("--locale", "en");
const kinds = list("--kinds", KINDS.join(","));
const routes = list("--routes", "authentication,backends,connections,settings,capabilities");
const themes = list("--themes", "dark,light,hc,hcLight");
const WIDTHS = [639, 640, 859, 860, 1439, 1440, 1441];
const log = report(OUT, `DR5 geometry · ${LOCALE}`);

/** Runs in the page: `rootSelector` is the laid-out page. */
const probe = (rootSelector) => `(() => {
  const page = document.querySelector(${JSON.stringify(rootSelector)});
  const view = document.documentElement.clientWidth;
  const r = page.getBoundingClientRect();
  const label = (e) => e.dataset.key || e.dataset.field || e.id || e.textContent.trim().slice(0, 40) || e.tagName;
  const clipped = [...page.querySelectorAll('button, input, textarea, select, label, h1, h2, td, th, [role=combobox], [role=switch]')].filter((e) => {
    const b = e.getBoundingClientRect(); if (b.width <= 1 || b.height <= 1) return false; // visually hidden text is meant to be cut
    const style = getComputedStyle(e);
    // Past the page's edge, or text cut off by its own box.
    return b.right > r.right + 1 || b.left < r.left - 1 || (e.tagName !== 'INPUT' && e.tagName !== 'TEXTAREA' && style.overflowX === 'hidden' && style.textOverflow !== 'ellipsis' && e.scrollWidth > e.clientWidth + 1);
  }).slice(0, 12).map(label);
  const groups = page.querySelector('.cm-editor-groups');
  const foot = page.querySelector('.cm-editor-foot .cm-editor-actions');
  const lum = (c) => { const [R, G, B] = c.match(/[\\d.]+/g).map(Number).map((v) => v / 255).map((v) => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * R + 0.7152 * G + 0.0722 * B; };
  const backdrop = (e) => { for (; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (!/rgba\\(.*, 0\\)|transparent/.test(c)) return c; } return getComputedStyle(document.body).backgroundColor; };
  const contrast = [...page.querySelectorAll('h1, label, [data-key="editor:submit"], [data-key="editor:close"]')].filter((e) => !e.disabled && e.getBoundingClientRect().width).map((e) => { const a = lum(getComputedStyle(e).color), b = lum(backdrop(e)); return { e: label(e), ratio: Math.round((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) * 10) / 10 }; }).filter((x) => x.ratio < 4.5);
  return { view, width: Math.round(r.width), left: Math.round(r.left), right: Math.round(view - r.right), scroll: document.scrollingElement.scrollWidth,
    columns: groups ? getComputedStyle(groups).gridTemplateColumns.split(' ').length : null, split: page.querySelector('.cc-split')?.dataset.mode ?? null,
    footRight: foot ? Math.round(r.right - foot.getBoundingClientRect().right) : null, clipped, contrast };
})()`;

function judge(name, width, m) {
  const problems = [];
  if (width < 640) { if (m.width !== 640 || m.scroll < 640) problems.push("below 640 the page keeps 640 and scrolls"); }
  else if (width <= 1440) { if (Math.abs(m.width - width) > 16 || m.scroll > width + 1) problems.push("the page fills the frame without sideways scrolling"); }
  else if (m.width > 1440 || Math.abs(m.left - m.right) > 16) problems.push("above 1440 the page is capped and centred");
  if (m.clipped.length) problems.push("clipped controls");
  if (m.split !== null && m.split !== (width >= 860 ? "wide" : "narrow")) problems.push("list/detail transition is at 860");
  log.check(`${name} @${width}`, problems.length === 0, { ...m, problems });
}

async function measure(name, run, rootSelector) {
  for (const width of WIDTHS) {
    await setWebviewSize(ed, width, 900);
    await sleep(400);
    judge(name, width, await run((p) => p.eval(probe(rootSelector))));
  }
  for (const theme of themes) {
    await setTheme(ed, theme);
    for (const width of [640, 1440]) {
      await setWebviewSize(ed, width, 900);
      const m = await run((p) => p.eval(probe(rootSelector)));
      log.check(`${name} ${theme} @${width}: readable and unclipped`, m.contrast.length === 0 && m.clipped.length === 0, { contrast: m.contrast, clipped: m.clipped });
    }
  }
  await setTheme(ed, "dark");
  await clearWebviewSize(ed);
}

const ed = await openWindow({ locale: LOCALE, width: 1900 });
try {
  // Hide the sidebar so the editor area can hold the widest frame.
  await key(ed, "b", { ctrl: true, code: "KeyB", vk: 66 });
  for (const kind of kinds) {
    try {
      await prepare(ed, kind);
      await openEditor(ed, kind);
      const title = (await tabs(ed)).find((x) => x.active)?.label ?? "";
      log.check(`${kind}: the tab title is readable`, title !== "" && !/cmform|[0-9a-f]{24}/.test(title), { title });
      await measure(`editor ${kind}`, (fn) => withForm(ed, fn), ".cm-editor");
      await fill(ed, kind, "dr5geometry");
      await measure(`editor ${kind} filled`, (fn) => withForm(ed, fn), ".cm-editor");
    } catch (e) { log.fail(`editor ${kind}`, e); await log.shot(ed, `failed-${kind}`).catch(() => undefined); await key(ed, "Escape", { code: "Escape", vk: 27 }); }
    await closeAll(ed);
  }
  for (const route of routes) {
    try {
      await command(ed, "CodeMCP: Open Control Center");
      await sleep(1500);
      await navTo(ed, route);
      await measure(`page ${route}`, (fn) => withCC(ed, fn), "main");
    } catch (e) { log.fail(`page ${route}`, e); await key(ed, "Escape", { code: "Escape", vk: 27 }); }
  }
} catch (e) {
  log.fail("setup", e);
} finally {
  await close(ed);
  log.done();
}
