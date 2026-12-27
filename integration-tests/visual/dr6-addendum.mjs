// DR6 addendum: horizontal scroll at and below 640 with a vertical scrollbar, draft names, the off state of Capabilities
// and the narrow dialog footer. Screenshots are few and deliberate; everything else is probed.
// usage: node integration-tests/visual/dr6-addendum.mjs --out <dir> --locale vi --only scroll|drafts|off [--theme dark]
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answer, closeAll, clickTabClose, dialogText, ENTRIES, fill, formState, openEditor, pressKey, submit, tabs, typeInto } from "./dr5-kit.mjs";
import { click, evaluate } from "./harness.mjs";
import { arg, center, clearWebviewSize, close, command, escape, LOCALE, openWindow, pressAction, setWebviewSize, sleep, start, step, surfaceDialog, t, THEME, webviewRect, withCC, withSurface } from "./dr6-kit.mjs";

const only = arg("--only", "scroll,drafts,off").split(",");
const log = start(`addendum ${only.join(",")}`);
const off = only.includes("off");
const ed = await openWindow({ settings: off ? { "codemcp.capabilities.enabled": false } : {} });
const cc = (expr) => withCC(ed, (p) => p.eval(expr));
const shot = async (name) => log.shot(ed, `${name}__${LOCALE}__${THEME}`, await webviewRect(ed));
const clickRole = (find) => cc(`(() => { const e = ${find}; if (!e) return false; for (const type of ['mousedown', 'mouseup', 'click']) e.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 })); return e.textContent.trim() || true; })()`);
const tabByText = (label) => clickRole(`[...document.querySelectorAll('[role=tab]')].find((x) => x.textContent.trim().startsWith(${JSON.stringify(label)}))`);

// ---- horizontal scroll ----------------------------------------------------------------------------------------------------------
const SCROLL = `(() => {
  const d = document.documentElement;
  const inner = [...document.body.querySelectorAll('*')].filter((e) => e.clientWidth > 0 && e.scrollWidth > e.clientWidth + 1 && /(auto|scroll)/.test(window.getComputedStyle(e).overflowX))
    .slice(0, 5).map((e) => (e.className.toString().slice(0, 50) || e.tagName) + ' ' + (e.scrollWidth - e.clientWidth));
  const vscroll = [d, document.body, ...document.body.querySelectorAll('*')].some((e) => e.scrollHeight > e.clientHeight + 1 && (e === d || /(auto|scroll)/.test(window.getComputedStyle(e).overflowY)));
  return { view: window.innerWidth, client: d.clientWidth, h: d.scrollWidth - d.clientWidth, inner, vscroll };
})()`;
const results = [];
async function probe(surface, name, { shootAt } = {}) {
  for (const width of [640, 500]) {
    await setWebviewSize(ed, width, 600);
    await sleep(500);
    const g = await withSurface(ed, surface, (p) => p.eval(SCROLL));
    results.push({ name, width, ...g });
    const ok = width === 640 ? g.h <= 0 && g.inner.length === 0 : g.inner.length === 0;
    log.check(`hscroll ${name} ${width}`, ok, g);
    if (!ok || shootAt === width) await shot(`scroll-${name}-${width}`);
  }
  await clearWebviewSize(ed);
}

async function makeNeeds(kind) {
  for (const need of ENTRIES[kind].needs ?? []) {
    await makeNeeds(need);
    if ((ed.prepared ??= new Set()).has(need)) continue;
    await openEditor(ed, need);
    await fill(ed, need, `dr6need${need}`);
    await pressKey(ed, "submit");
    for (let i = 0; i < 12 && await formState(ed); i++) {
      await sleep(900);
      if (await dialogText(ed).catch(() => null)) await answer(ed, t("editor.profile.create_without_key"));
      else if ((await formState(ed))?.review) await pressKey(ed, "confirm");
      else if ((await formState(ed))?.pending === false) break;
    }
    ed.prepared.add(need);
    await closeAll(ed);
  }
}

async function scroll() {
  for (const route of ["overview", "operations", "connections", "authentication", "permissions", "backends", "settings", "capabilities", "diagnostics", "agents", "browser"]) await step(ed, log, `scroll ${route}`, async () => {
    await center(ed, route);
    await setWebviewSize(ed, 1440, 900);
    const n = await cc("document.querySelectorAll('main [role=tab], .cc-tabs [role=tab]').length");
    for (let i = 0; i < Math.max(1, n); i++) {
      await setWebviewSize(ed, 1440, 900);
      if (n) {
        await pointTab(i);
        log.check(`${route}-${i}: tab selected`, await cc(`document.querySelectorAll('main [role=tab], .cc-tabs [role=tab]')[${i}].getAttribute('aria-selected') === 'true'`), i);
      }
      await probe("cc", `${route}-${i}`, route === "settings" && i === 0 ? { shootAt: 640 } : {});
    }
  });
  for (const kind of ["bearer", "gateway", "named", "mcp-server", "routing"]) await step(ed, log, `scroll editor ${kind}`, async () => {
    await makeNeeds(kind);
    if (kind === "bearer") {
      await tokensPage();
      await pressAction(ed, "ui.tokens.new");
      await sleep(2500);
    } else await openEditor(ed, kind);
    await sleep(800);
    await probe("form", `editor-${kind}`, kind === "routing" ? { shootAt: 640 } : {});
    await closeAll(ed);
  });
  log.note("scroll: probes", { total: results.length, withVerticalScroll: results.filter((r) => r.width === 640 && r.vscroll).length, clientAt640: [...new Set(results.filter((r) => r.width === 640).map((r) => r.client))] });
}

// ---- drafts and the narrow dialog -------------------------------------------------------------------------------------------------
/** A pointer click on a tab, as a person does it. */
async function pointTab(label) {
  const pick = typeof label === "number" ? `document.querySelectorAll('main [role=tab], .cc-tabs [role=tab]')[${label}]` : `[...document.querySelectorAll('[role=tab]')].find((x) => x.textContent.trim().startsWith(${JSON.stringify(label)}))`;
  const r = await cc(`(() => { const e = ${pick}; if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (!r) throw new Error(`no tab ${label}`);
  const f = await webviewRect(ed);
  await click(ed, f.x + r.x, f.y + r.y);
  await sleep(1500);
}
async function tokensPage() {
  await center(ed, "authentication");
  await pointTab(t("presentation.oauth_page.bearer_tokens"));
  if (!await cc("!!document.querySelector('[data-key=\"pick:token-status\"]')")) throw new Error("the Bearer tokens tab did not open");
}
async function drafts() {
  const names = ["dr6 alpha", "dr6 twin", "dr6 twin"];
  await step(ed, log, "tokens", async () => {
    for (const name of names) {
      await tokensPage();
      await pressAction(ed, "ui.tokens.new");
      await sleep(2500);
      await fill(ed, "bearer", name);
      await submit(ed).catch((e) => log.note(`save ${name}: submit helper`, e.message));
      await sleep(2500);
      if ((await tabs(ed)).length > 1) await clickTabClose(ed);
      await sleep(800);
    }
  });
  await step(ed, log, "drafts", async () => {
    // Rows are told apart by position: two of the tokens carry the same name. The twins get the same new name, the other
    // one keeps its name and changes only a permission.
    await tokensPage();
    const rows = await cc("[...document.querySelectorAll('main [data-key^=\"ui.tokens.edit\"]')].map((e) => { for (let n = e.parentElement; n; n = n.parentElement) { const hit = n.innerText?.match(/dr6 (alpha|twin)/); if (hit) return { id: e.dataset.key.split(':')[2], name: hit[0] }; } return null; })");
    log.note("token rows", rows);
    for (const row of rows) {
      await tokensPage();
      await pressAction(ed, "ui.tokens.edit", row.id);
      await sleep(2000);
      if (row.name === "dr6 twin") await typeInto(ed, '[data-field="name"]', "dr6 same");
      else await withSurface(ed, "form", (p) => p.eval("(() => { const b = [...document.querySelectorAll('.cm-editor [role=checkbox]')].find((e) => !e.disabled); b.click(); return true; })()"));
      await sleep(900);
      await clickTabClose(ed);
    }
    await tokensPage();
    const heading = t("editor.drafts.heading");
    const text = await cc(`(document.querySelector('main [aria-label=${JSON.stringify(heading)}]') ?? document.querySelector('main')).innerText`);
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    log.note("drafts: lines", lines.slice(0, 30));
    const titles = lines.filter((l) => l.includes("dr6 "));
    log.check("drafts: no name said twice in a title", titles.length === 3 && titles.every((l) => new Set(l.match(/dr6 \w+/g)).size === l.match(/dr6 \w+/g).length), titles);
    const detail = (name) => lines.flatMap((l, i) => (l.includes(name) ? [lines[i + 1]] : []));
    const unique = detail("dr6 alpha"), twins = detail("dr6 twin");
    log.check("drafts: ids only on the ambiguous ones", unique.length === 1 && !unique[0].includes(" · ") && twins.length === 2 && twins.every((d) => d.includes(" · ")) && twins[0] !== twins[1], { unique, twins });
    await setWebviewSize(ed, 640, 900);
    await shot("drafts-640");
    await setWebviewSize(ed, 400, 800);
    await sleep(500);
    if (!await clickRole(`[...document.querySelectorAll('main button')].find((e) => e.textContent.trim() === ${JSON.stringify(t("editor.drafts.discard"))})`)) throw new Error("no discard button");
    await sleep(1200);
    const footer = await cc(`(() => { const d = [...document.querySelectorAll('[role=alertdialog],[role=dialog]')].find((e) => e.getBoundingClientRect().width > 0); if (!d) return null; const b = [...d.querySelectorAll('button')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => { const r = e.getBoundingClientRect(); return { text: e.textContent.trim() || e.getAttribute('aria-label'), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), focused: e === document.activeElement, variant: e.dataset.variant }; }); return { words: d.innerText, width: Math.round(d.getBoundingClientRect().width), buttons: b }; })()`);
    log.note("narrow dialog: buttons in DOM (Tab) order", footer);
    const b = footer?.buttons.filter((x) => x.w > 60) ?? [];
    log.check("narrow dialog: visual order follows Tab order", b.length >= 2 && b.every((x, i) => i === 0 || x.y > b[i - 1].y + 1 || (Math.abs(x.y - b[i - 1].y) <= 1 && x.x > b[i - 1].x)), b);
    await shot("dialog-discard-400");
    await escape(ed);
    await clearWebviewSize(ed);
  });
}

// ---- Capabilities off ------------------------------------------------------------------------------------------------------------
async function capabilitiesOff() {
  const tabNames = ["overview", "servers", "tools", "definitions", "profiles", "bundles", "diagnostics"];
  const label = (n) => t(n === "diagnostics" ? "common.diagnostics" : `capabilities.tab.${n}`);
  const count = (s, w) => s.split(w).length - 1;
  const state = () => cc(`({ text: document.querySelector('main').innerText, buttons: [...document.querySelectorAll('button')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => e.textContent.trim()) })`);
  async function sweep(round) {
    for (const name of tabNames) await step(ed, log, `off ${round} ${name}`, async () => {
      await center(ed, "capabilities");
      await tabByText(label(name));
      await sleep(1000);
      const { text, buttons } = await state();
      const n = { off: count(text, t("capabilities.off.title")), empty: text.includes(t("capabilities.servers.empty")), add: buttons.filter((b) => b === t("capabilities.button.add")).length, import: buttons.filter((b) => b === t("capabilities.button.import")).length };
      log.check(`off ${round} ${name}: one off state, no 'no servers', no duplicate Add/Import`, n.off === 1 && !n.empty && n.add <= 1 && n.import <= 1, { ...n, text: text.slice(0, 700) });
      if (round === "bare" && name === "servers") await shot("off-servers");
      if (round === "bare" && name === "tools") await shot("off-tools");
    });
  }
  await sweep("bare");
  await step(ed, log, "off: header Add opens the editor", async () => {
    await center(ed, "capabilities");
    await tabByText(label("servers"));
    await sleep(1000);
    await pressAction(ed, "capabilities.server.add");
    await sleep(2000);
    const f = await withSurface(ed, "form", (p) => p.eval("document.querySelector('.cm-editor').innerText"));
    log.check("off: Add opens the editor with the saved-only footnote", f.includes(t("capabilities.off.saved_only").slice(0, 30)), f.slice(-500));
    await closeAll(ed);
  });
  await step(ed, log, "off: header Import answers", async () => {
    await center(ed, "capabilities");
    await tabByText(label("servers"));
    await sleep(1000);
    await pressAction(ed, "capabilities.server.import");
    await sleep(2500);
    const seen = await surfaceDialog(ed, "cc") ?? await dialogText(ed) ?? await evaluate(ed, "[...document.querySelectorAll('.quick-input-widget, .notifications-toasts .notification-list-item')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => e.innerText).join('|') || null");
    log.check("off: Import opens its flow", !!seen, seen?.slice(0, 400));
    await escape(ed);
    await command(ed, "Notifications: Clear All Notifications").catch(() => undefined);
    await closeAll(ed);
  });
  await step(ed, log, "off with a saved server", async () => {
    const dir = join(ed.folder, ".agents");
    mkdirSync(dir, { recursive: true });
    if (!existsSync(join(dir, "mcp.json"))) writeFileSync(join(dir, "mcp.json"), JSON.stringify({ schemaVersion: 1, servers: { "dr6-off": { transport: "stdio", command: "node", args: ["-v"] } } }));
    await sleep(3000);
    await sweep("saved");
    await center(ed, "capabilities");
    await tabByText(label("overview"));
    await setWebviewSize(ed, 1440, 900);
    await shot("off-overview-saved");
    await clearWebviewSize(ed);
  });
}

try {
  if (only.includes("scroll")) await scroll();
  if (only.includes("drafts")) await drafts();
  if (off) await capabilitiesOff();
  if (only.includes("sample")) await step(ed, log, "settings sample", async () => {
    await center(ed, "settings");
    await setWebviewSize(ed, 640, 900);
    await sleep(800);
    await shot("settings-640");
  });
} finally {
  await close(ed);
  log.done();
}
