// DR6 Control Center pages: every route and tab at 640 and 1440 (and the sidebar at two widths), drafts under a still tab
// bar with distinct names and a confirmed discard (audit 06/07), a save hidden by the token filter (11), Settings search
// into a hidden Named field (09) and one draft owner for the tunnel fields (08).
// usage: node integration-tests/visual/dr6-pages.mjs --out <dir> [--locale en|vi] [--theme dark] [--only routes,drafts,filtered,settings,owner]
import { closeAll, clickTabClose, fill, submit, tabs, typeInto } from "./dr5-kit.mjs";
import { arg, center, close, GEOMETRY, LOCALE, measure, openWindow, pressAction, setSidebarWidth, setWebviewSize, clearWebviewSize, sleep, start, step, surfaceDialog, t, typeAt, withCC, withSurface, escape, webviewRect } from "./dr6-kit.mjs";

const ROUTES = ["overview", "operations", "subagent", "plans", "tools.activity", "connections", "authentication", "permissions", "browser", "telegram", "runtimes", "diagnostics", "settings", "capabilities", "about", "whatsNew"];
const only = arg("--only")?.split(",");
const want = (n) => !only || only.includes(n);
const log = start("pages");
const ed = await openWindow({ settings: { "codemcp.cloudflare.named.authMode": "oauth" } });

const cc = (expr) => withCC(ed, (p) => p.eval(expr));
const mainText = () => cc("document.querySelector('main').innerText");
const clickTab = (i) => cc(`(() => { const e = document.querySelectorAll('main [role=tab], .cc-tabs [role=tab]')[${i}]; if (!e) return false; for (const type of ['mousedown', 'mouseup', 'click']) e.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 })); return e.textContent.trim(); })()`);
const pressButton = (label) => cc(`(() => { const b = [...document.querySelectorAll('main button, main [role=tab]')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(label)}) && !e.disabled); if (!b) return false; setTimeout(() => b.click(), 30); return true; })()`);

async function tokensPage() {
  await center(ed, "authentication");
  // Center keeps the tab the person was on, so "Manage tokens" (on Sign-in) is absent when Bearer tokens is already open.
  if (!await pressButton(t("presentation.auth.manage_tokens"))) await cc(`(() => { const e = [...document.querySelectorAll('[role=tab]')].find((x) => x.textContent.trim().startsWith(${JSON.stringify(t("presentation.oauth_page.bearer_tokens"))})); for (const type of ['mousedown', 'mouseup', 'click']) e?.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 })); return !!e; })()`);
  await sleep(1500);
  if (!await cc("!!document.querySelector('[data-key=\"pick:token-status\"], [data-key^=\"ui.tokens\"]')")) throw new Error("the Bearer tokens tab did not open");
}
async function createToken(name) {
  await tokensPage();
  await pressAction(ed, "ui.tokens.new");
  await sleep(2500);
  await fill(ed, "bearer", name);
  await saveToken(name);
}
// The submit helper polls the form frame, which the applied form disposes; the saved row is the evidence, the shot shows what is left on screen.
async function saveToken(name) {
  await submit(ed).catch((e) => log.note(`save ${name}: submit helper`, e.message));
  await sleep(2500);
  await log.shot(ed, `after-save__${LOCALE}__${name.replace(/\s+/g, "-").slice(-12)}`);
  log.note(`save ${name}: editor tabs`, await tabs(ed));
  if ((await tabs(ed)).length > 1) await clickTabClose(ed);
  await sleep(800);
}
const tabBarTop = () => cc("Math.round(document.querySelector('main [role=tablist], .cc-tabs [role=tablist]')?.getBoundingClientRect().top ?? -1)");

try {
  if (want("routes")) for (const route of ROUTES) await step(ed, log, `route ${route}`, async () => {
    await center(ed, route);
    await setWebviewSize(ed, 1440, 900);
    const tabs = await cc("[...document.querySelectorAll('main [role=tab], .cc-tabs [role=tab]')].length");
    await measure(ed, log, "cc", `page-${route}`);
    for (let i = 1; i < tabs; i++) {
      await setWebviewSize(ed, 1440, 900);
      const label = await clickTab(i);
      await sleep(900);
      await measure(ed, log, "cc", `page-${route}-${i}-${String(label).replace(/[^\p{L}\p{N}]+/gu, "-")}`, [640, 1440], { shot: false });
    }
    await clearWebviewSize(ed);
  });

  if (want("routes")) await step(ed, log, "sidebar widths", async () => {
    for (const width of [220, 320]) {
      const got = await setSidebarWidth(ed, width);
      await sleep(600);
      const g = await withSurface(ed, "sidebar", (p) => p.eval(GEOMETRY));
      log.check(`geometry sidebar ${Math.round(got)}`, g.hscroll <= 1 && g.outside.length === 0 && g.clipped.length === 0, g);
      await log.shot(ed, `sidebar__${LOCALE}__${Math.round(got)}`);
    }
    await setSidebarWidth(ed, 260);
  });

  const long = ["dr6 build server for the nightly integration pipeline alpha", "dr6 build server for the nightly integration pipeline bravo"];
  if (want("drafts") || want("filtered")) await step(ed, log, "tokens for drafts", async () => { for (const name of long) await createToken(name); });

  if (want("drafts")) await step(ed, log, "drafts", async () => {
    await tokensPage();
    const before = await tabBarTop();
    const ids = await cc("[...new Set([...document.querySelectorAll('[data-key^=\"ui.tokens.edit\"]')].map((e) => e.dataset.key))]");
    for (let i = 0; i < 2; i++) {
      await tokensPage();
      await pressAction(ed, "ui.tokens.edit", ids[i] ? ids[i].split(":")[3 - 1] : "");
      await sleep(2000);
      await typeInto(ed, '[data-field="name"]', `${long[i]} renamed`);
      await sleep(600);
      await clickTabClose(ed);
    }
    await tokensPage();
    // The draft rows only: the token rows below carry the same names.
    const drafts = await cc(`[...document.querySelectorAll('main [data-id^="draft:"]')].map((e) => e.innerText)`);
    log.check("drafts: listed with both names", drafts.length === 2 && long.every((n) => drafts.some((d) => d.includes(n.slice(-5)))), drafts);
    const after = await tabBarTop();
    log.check("drafts: the tab bar does not move", before === after, { before, after });
    const titles = await cc(`[...document.querySelectorAll('main [data-key], main .cc-row-title')].map((e) => e.textContent.trim()).filter((x) => x.includes('dr6'))`);
    log.note("drafts: row titles", titles);
    await measure(ed, log, "cc", "drafts-authentication");
    await setWebviewSize(ed, 1440, 900);
    if (!await pressButton(t("editor.drafts.discard"))) throw new Error("no discard button on the draft rows");
    await sleep(1200);
    const dialog = await surfaceDialog(ed, "cc");
    log.check("drafts: discarding asks first", !!dialog, dialog);
    if (dialog) { await log.shot(ed, `drafts-discard-dialog__${LOCALE}`, await webviewRect(ed)); await escape(ed); await sleep(800); }
    log.check("drafts: Escape keeps the draft", (await mainText()).includes(t("editor.drafts.discard")));
    await clearWebviewSize(ed);
  });

  if (want("filtered")) await step(ed, log, "filtered save", async () => {
    await tokensPage();
    await cc(`(() => { document.querySelector('[data-key="pick:token-status"]').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' })); return true; })()`);
    await sleep(600);
    const picked = await cc(`(() => { const o = [...document.querySelectorAll('[role=option]')].find((e) => e.textContent.trim() === ${JSON.stringify(t("presentation.tokens.revoked"))}); if (!o) return false; for (const type of ['pointerdown', 'pointerup']) o.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerType: 'mouse' })); if (o.isConnected) o.click(); return true; })()`);
    if (!picked) throw new Error("no revoked filter option");
    await sleep(900);
    await pressAction(ed, "ui.tokens.new");
    await sleep(2000);
    await fill(ed, "bearer", "dr6filtered");
    await saveToken("dr6filtered");
    const read = () => cc("({ text: document.querySelector('main').innerText, filter: document.querySelector('[data-key=\"pick:token-status\"]')?.textContent.trim(), focus: document.activeElement?.textContent.trim().slice(0, 80) })");
    const page = await read();
    log.check("filtered save: the user's filter stays", page.filter === t("presentation.tokens.revoked"), page.filter);
    await measure(ed, log, "cc", "filtered-save");
    const reveal = await cc(`[...document.querySelectorAll('main button')].map((b) => b.textContent.trim())`);
    log.note("filtered save: buttons offered (expect a one-time reveal)", reveal);
    log.check("filtered save: the hidden result is announced", reveal.some((b) => /show|hiện/i.test(b)), page.text?.slice(0, 500));
    await cc(`(() => { const b = [...document.querySelectorAll('main button')].find((e) => /show it once|hiện/i.test(e.textContent)); if (b) setTimeout(() => b.click(), 30); return !!b; })()`);
    await sleep(1500);
    const shown = await read();
    log.check("filtered save: reveal shows the saved row and keeps the filter", shown.text.includes("dr6filtered") && shown.filter === t("presentation.tokens.revoked"), shown);
    await log.shot(ed, `filtered-save-revealed__${LOCALE}`, await webviewRect(ed));
  });

  if (want("settings")) await step(ed, log, "settings hidden field", async () => {
    for (const round of [1, 2]) {
      await center(ed, "settings");
      await typeAt(ed, "cc", '[data-key="search"]', "audience");
      await sleep(1200);
      await pressAction(ed, "ui.named.edit", "cloudflare.named.audience");
      await sleep(2500);
      const f = await withSurface(ed, "form", (p) => p.eval("({ field: document.activeElement?.dataset.field ?? document.activeElement?.tagName, text: document.querySelector('.cm-editor').innerText.slice(0, 900) })"));
      log.check(`settings: hidden Named field focuses the method (try ${round})`, f.field === "cloudflare.named.authMode", f);
      if (round === 1) await measure(ed, log, "form", "settings-named-hidden-field");
    }
    await closeAll(ed);
  });

  if (want("owner")) await step(ed, log, "tunnel field owner", async () => {
    await center(ed, "settings");
    await typeAt(ed, "cc", '[data-key="search"]', "openai");
    await sleep(1500);
    const inputs = await cc("[...document.querySelectorAll('main input:not([type=search])')].map((e) => ({ id: e.id, type: e.type }))");
    log.note("owner: editable inputs on Settings for openai", inputs);
    await measure(ed, log, "cc", "settings-openai");
    if (inputs.length === 0) return log.check("owner: Settings only navigates to the tunnel fields", true);
    await typeAt(ed, "cc", "main input:not([type=search])", "dr6-owner");
    await center(ed, "connections");
    await cc(`(() => { const b = [...document.querySelectorAll('[role=tab]')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(t("presentation.connections_page.openai"))})); for (const type of ['mousedown', 'mouseup', 'click']) b?.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 })); return true; })()`);
    await sleep(1200);
    const values = await cc("[...document.querySelectorAll('main input')].map((e) => e.value)");
    log.check("owner: one draft follows the field across both pages", values.includes("dr6-owner"), values);
    await log.shot(ed, `owner-connections__${LOCALE}`, await webviewRect(ed));
  });
} finally {
  await close(ed);
  log.done();
}
