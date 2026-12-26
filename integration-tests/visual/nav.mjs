// Page navigation shared by the visual passes (ui-review.mjs, dr3.mjs): real pointer presses, "Find a page" and the section tabs.
import { ccPage, click, sleep, webviewRect } from "./harness.mjs";

/** The navigation group of every routed page. */
export const GROUP = { overview: "overview", operations: "work", agents: "work", managed: "work", plans: "work", "tools.activity": "work", "tools.reviews": "work", "tools.changes": "work", "tools.capabilities": "work", "tools.skills": "work", "tools.memory": "work", connections: "access", authentication: "access", permissions: "access", backends: "integrations", browser: "integrations", telegram: "integrations", runtimes: "system", diagnostics: "system", settings: "system", whatsNew: "system", about: "system" };

/** Fonts loaded and the page's markup unchanged for a moment. */
export async function settle(p) {
  let prev = -1;
  for (let i = 0; i < 40; i++) {
    const n = await p.eval(`(async () => { await document.fonts.ready; return document.body.innerHTML.length; })()`);
    if (n === prev && !(await p.eval(`!!document.querySelector('[aria-busy="true"]')`))) return;
    prev = n;
    await sleep(250);
  }
}

/** Runs `expr` in the Control Center page and closes the session. */
export async function inPage(ed, expr) {
  const p = await ccPage(ed);
  try { return await p.eval(expr); } finally { p.close(); }
}

/** A real pointer click on an element of the webview (Radix tabs and menus act on pointer events). */
export async function press(ed, selector, { wait = 900 } = {}) {
  const r = await inPage(ed, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({ block: 'center' }); const b = e.getBoundingClientRect(); return { x: b.x + Math.min(b.width / 2, 40), y: b.y + b.height / 2 }; })()`);
  if (!r) return false;
  const frame = await webviewRect(ed);
  await click(ed, frame.x + r.x, frame.y + r.y);
  await sleep(wait);
  return true;
}

/** Sends the page to a route through "Find a page" (it works at every width, unlike the header menus). */
export async function goto(ed, route) {
  const tab = route.startsWith("tools.") ? "tools.activity" : route === "managed" ? "agents" : route;
  const p = await ccPage(ed);
  try {
    const pick = async (key) => {
      for (let i = 0; i < 20; i++) {
        if (await p.eval(`(() => { const e = document.querySelector('[data-key="${key}"]'); if (!e) return false; e.click(); return true; })()`)) return;
        await sleep(150);
      }
      throw new Error(`no ${key}`);
    };
    await p.eval(`(() => { document.scrollingElement.scrollTop = 0; return 1; })()`);
    if (!(await p.eval(`!!document.querySelector('.cc-find')`))) await pick((await p.eval(`!!document.querySelector('.cc-header[data-compact]')`)) ? "nav-picker" : "find:open");
    if (tab === "overview") await pick("find:overview");
    else {
      await pick(`find:${GROUP[tab]}`);
      await pick(`find:${tab}`);
    }
  } finally { p.close(); }
  await sleep(900);
  if (route !== "tools.activity" && route.startsWith("tools.")) await press(ed, `[data-key="tab:${route}"]`);
  if (route === "managed") await press(ed, `[data-key="tab:managed"]`);
}

/** The section tabs the current page draws (route tabs are pages of their own). */
export const sectionTabs = (ed) => inPage(ed, `[...document.querySelectorAll('main .cc-tabs [data-key^="ui."]')].map((e) => e.getAttribute('data-key'))`);

/** Opens the section tab of `route` whose key ends in `:tab`; false when the page has no such section. */
export async function section(ed, tab) {
  const want = (await sectionTabs(ed)).find((t) => t.endsWith(`:${tab}`));
  return want ? press(ed, `[data-key="${want}"]`) : false;
}
