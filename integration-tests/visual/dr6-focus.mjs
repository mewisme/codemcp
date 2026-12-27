// DR6 focus rings (audit 12) in one theme: Tab and Shift+Tab over the sidebar, Control Center, editor forms and the
// approval page; arrows on tab bar, radios and menus; Escape closes menus and dialogs and returns focus to the opener.
// Each stop's computed outline/box-shadow/border colors are compared with the resolved --ds-focus (peach dark, deep orange
// light, theme color in high contrast), with one unclipped ring per control.
// usage: node integration-tests/visual/dr6-focus.mjs --out <dir> --theme dark|light|hc|hcLight [--locale en|vi] [--only sidebar,cc,editor,menus,dialog,approval]
import { closeAll, fill, openEditor, submit } from "./dr5-kit.mjs";
import { mcp, approvalPage } from "./harness.mjs";
import { arg, arrow, center, click, close, enter, escape, evaluate, focused, focusProblems, LOCALE, openWindow, sidebarRect, sleep, space, start, step, t, tab, tabWalk, THEME, webviewRect, withCC, withSurface } from "./dr6-kit.mjs";

const only = arg("--only")?.split(",");
const want = (n) => !only || only.includes(n);
const log = start("focus");
const ed = await openWindow({ width: 1600 });

const shot = async (name) => log.shot(ed, `${name}__${LOCALE}__${THEME}`);
/** Gives the frame the keyboard by clicking an empty corner of it. */
async function enterFrame(rect) {
  if (!rect) throw new Error("no webview frame");
  await click(ed, rect.x + rect.width - 3, rect.y + rect.height - 3);
  await sleep(300);
  await evaluate(ed, "0");
}
const expectRing = (name, f, extra = true) => { const problems = focusProblems(f); log.check(name, problems.length === 0 && extra, { id: f?.id, problems }); };
const walk = async (surface, name, options) => back(surface, name, await tabWalk(ed, log, surface, name, options));
/** Shift+Tab from a stop inside the frame, so it cannot leave the webview for the workbench. */
async function back(surface, name, forward) {
  if (forward.length < 3) return log.skip(`focus ${name}: Shift+Tab`, "fewer than three stops");
  const k = Math.min(6, forward.length - 1);
  await tabTo(surface, (f) => f.id === forward[k], `stop ${forward[k]}`, 150);
  const seen = [];
  for (let i = 0; i < Math.min(5, k); i++) { await tab(ed, true); await sleep(120); seen.push((await focused(ed, surface))?.id); }
  const expected = seen.map((_, i) => forward[k - 1 - i]);
  log.check(`focus ${name}: Shift+Tab is the reverse of Tab`, JSON.stringify(seen) === JSON.stringify(expected), { seen, expected });
}
/** Tabs until the focused element matches; returns it or throws. */
async function tabTo(surface, match, what, max = 60) {
  for (let i = 0; i < max; i++) {
    await tab(ed);
    await sleep(100);
    const f = await focused(ed, surface);
    if (f && match(f)) return f;
  }
  throw new Error(`cannot reach ${what} with Tab`);
}
/** Selects an authentication tab by keyboard: the tab bar is one Tab stop, arrows reach the tab and Enter selects it. */
async function authTab(id) {
  await center(ed, "authentication");
  await enterFrame(await webviewRect(ed));
  let current = await tabTo("cc", (f) => f.role === "tab", "the tab bar");
  for (const dir of ["Right", "Right", "Right", "Right", "Left", "Left", "Left", "Left"]) {
    if (current.id.includes(`:${id}|`)) break;
    await arrow(ed, dir);
    await sleep(300);
    current = await focused(ed, "cc");
  }
  if (!current.id.includes(`:${id}|`)) throw new Error(`no ${id} tab: ${current.id}`);
  await enter(ed);
  await sleep(1500);
}
/** Each ring owner of the focused element with its computed styles, for a defect report. */
const RING_OWNERS = `(() => { const out = []; for (let n = document.activeElement, d = 0; n && n !== document.body && d < 4; n = n.parentElement, d++) for (const pseudo of [undefined, '::after', '::before']) { const s = window.getComputedStyle(n, pseudo); if (pseudo && s.content === 'none') continue; const o = s.outlineStyle !== 'none' ? s.outlineWidth + ' ' + s.outlineStyle + ' ' + s.outlineColor + ' offset ' + s.outlineOffset : null; const b = s.boxShadow !== 'none' ? s.boxShadow : null; if (o || b) out.push({ depth: d, pseudo, cls: String(n.className).slice(0, 120), outline: o, shadow: b, transition: s.transitionProperty + ' ' + s.transitionDuration }); } return out; })()`;
/** Stops the walk flagged once: measured again when settled, to tell a transition from a missing ring. */
async function settled(surface, match, what, name) {
  const f = await tabTo(surface, match, what, 150);
  const early = await withSurface(ed, surface, (p) => p.eval(RING_OWNERS));
  await sleep(800);
  const late = await focused(ed, surface);
  log.note(`${name}: owners`, { early, late: await withSurface(ed, surface, (p) => p.eval(RING_OWNERS)) });
  await shot(name);
  expectRing(`${name}: settled ring`, late, late?.id === f.id);
}
/** Opens a dialog from `opener`: focus inside with a ring, Tab and Shift+Tab stay inside, Escape returns to the opener. */
async function dialogKeys(name, opener, open) {
  const inDialog = () => withCC(ed, (p) => p.eval("!!document.activeElement?.closest('[role=dialog],[role=alertdialog]')"));
  await open();
  await sleep(1200);
  expectRing(`${name}: opens with focus inside`, await focused(ed, "cc"), await inDialog());
  await shot(`focus-${name.replace(/ /g, "-")}`);
  const inside = [];
  for (let i = 0; i < 5; i++) {
    await tab(ed, i > 2);
    await sleep(150);
    inside.push(await inDialog());
    expectRing(`${name}: Tab stop ${i + 1}`, await focused(ed, "cc"));
  }
  log.check(`${name}: focus stays inside with Tab and Shift+Tab`, inside.every(Boolean), inside);
  await escape(ed);
  await sleep(800);
  const back = await focused(ed, "cc");
  expectRing(`${name}: Escape returns focus to the opener`, back, back?.id === opener.id);
}
/** Arrow moves focus to another item of the same composite, with a ring. */
async function arrows(surface, name, dir) {
  // Compared by element: the radios of one group share their data attributes and have no text.
  await withSurface(ed, surface, (p) => p.eval("(() => { window.__qaPrev = document.activeElement; return true; })()"));
  await arrow(ed, dir);
  await sleep(300);
  const moved = await withSurface(ed, surface, (p) => p.eval("document.activeElement !== window.__qaPrev"));
  expectRing(`${name}: Arrow${dir} moves focus with a ring`, await focused(ed, surface), moved);
}
/** Opens with Enter, walks items with arrows, Escape returns focus to the opener. */
async function popup(surface, name, opener, itemRole) {
  await enter(ed);
  await sleep(600);
  const inside = await focused(ed, surface);
  log.check(`${name}: opening focuses an item`, inside?.role === itemRole, inside);
  await arrow(ed, "Down");
  await sleep(300);
  const next = await focused(ed, surface);
  // Menu and listbox items mark focus with a highlight; the ring rule applies to controls, so only record it.
  log.note(`${name}: highlighted item`, { id: next?.id, rings: next?.rings });
  await shot(`${name}-open`);
  await escape(ed);
  await sleep(600);
  const back = await focused(ed, surface);
  expectRing(`${name}: Escape returns focus to the opener`, back, back?.id === opener.id);
}

try {
  if (want("sidebar")) await step(ed, log, "sidebar", async () => {
    await enterFrame(await sidebarRect(ed));
    await walk("sidebar", "sidebar");
    await shot("focus-sidebar");
  });

  if (want("cc")) for (const route of ["overview", "connections", "authentication", "permissions", "settings", "capabilities", "backends"]) await step(ed, log, `control center ${route}`, async () => {
    await center(ed, route);
    await enterFrame(await webviewRect(ed));
    await walk("cc", `cc-${route}`, { max: 40, shots: 2 });
    if (route === "permissions") {
      await settled("cc", (x) => x.id.includes("ui.permissions.preview::ask"), "the current mode row", "permissions-current-row");
      await settled("cc", (x) => x.id.includes("chip:gateway"), "the gateway chip", "gateway-chip");
    }
    if (route === "connections") await settled("cc", (x) => x.id.includes("ui.connections.tab::openai"), "the OpenAI row", "connections-openai");
  });

  if (want("cc")) await step(ed, log, "tab bar", async () => {
    await center(ed, "authentication");
    await enterFrame(await webviewRect(ed));
    const first = await tabTo("cc", (f) => f.role === "tab", "the tab bar");
    expectRing("tab bar: ring on the focused tab", first);
    await arrows("cc", "tab bar", "Right");
    const moved = await focused(ed, "cc");
    log.check("tab bar: arrows do not select", moved?.selected === "false", moved);
    await shot("focus-tabbar");
  });

  if (want("dialog")) await step(ed, log, "dialog", async () => {
    // openEditor reaches the bearer form through the Sign-in tab's link.
    await authTab("methods");
    await openEditor(ed, "bearer");
    await fill(ed, "bearer", "dr6dialog");
    // The editor closes itself on success, which can drop the page under the helper; the token row below is the proof.
    await submit(ed).catch((e) => log.note("dialog: submit", String(e.message)));
    await closeAll(ed);
    await authTab("tokens");
    // Focus the revoke control by keyboard when it is inline; a row menu item is reached through its menu.
    const inline = await withCC(ed, (p) => p.eval(`!!document.querySelector('[data-key^="ui.tokens.revoke"]')`));
    const opener = inline
      ? await tabTo("cc", (f) => f.id.includes("ui.tokens.revoke"), "Revoke")
      : await tabTo("cc", (f) => f.id.includes("menu:"), "a row menu");
    await dialogKeys("dialog", opener, async () => {
      await enter(ed);
      if (inline) return;
      await sleep(600);
      let item = await focused(ed, "cc");
      for (let i = 0; i < 6 && !item?.id.includes("ui.tokens.revoke"); i++) {
        await arrow(ed, "Down");
        await sleep(300);
        item = await focused(ed, "cc");
      }
      if (!item?.id.includes("ui.tokens.revoke")) throw new Error(`no Revoke item in the row menu: ${item?.id}`);
      await enter(ed);
    });
  });

  if (want("editor")) await step(ed, log, "editor controls", async () => {
    await authTab("methods");
    await openEditor(ed, "bearer");
    await fill(ed, "bearer", "dr6focus");
    await enterFrame(await webviewRect(ed));
    await walk("form", "editor-bearer");
    const box = await tabTo("form", (f) => f.role === "checkbox", "a checkbox");
    const before = box.checked;
    await space(ed);
    await sleep(500);
    const toggled = await focused(ed, "form");
    expectRing("editor checkbox: Space toggles and keeps the ring", toggled, toggled?.checked !== before);
    await space(ed);
    const select = await tabTo("form", (f) => f.role === "combobox", "the expiry select");
    await popup("form", "editor-select", select, "option");
    await closeAll(ed);
    await openEditor(ed, "mcp-server");
    await enterFrame(await webviewRect(ed));
    await walk("form", "editor-mcp");
    await tabTo("form", (f) => f.role === "radio", "a radio");
    await arrows("form", "radio group", "Down");
    await shot("focus-radio");
    await closeAll(ed);
  });

  if (want("dialog")) await step(ed, log, "draft dialog", async () => {
    await closeAll(ed);
    await authTab("methods");
    // The editor step left a bearer draft, so "Create token" asks whether to continue it.
    await authTab("tokens");
    const opener = await tabTo("cc", (f) => f.id.endsWith(`|${t("presentation.tokens.create_token")}`), "Create token");
    await dialogKeys("draft dialog", opener, () => enter(ed));
  });

  if (want("menus")) await step(ed, log, "control center menus", async () => {
    await center(ed, "authentication");
    await enterFrame(await webviewRect(ed));
    const header = await tabTo("cc", (f) => /\|(group:|menu:)/.test(f.id), "a header menu");
    await popup("cc", "header-menu", header, "menuitem");
  });

  if (want("approval")) await step(ed, log, "approval page", async () => {
    await closeAll(ed);
    const call = mcp(ed, "write_file", { path: "dr6-focus.txt", content: "focus\n" }).catch(() => undefined);
    const page = await approvalPage(ed, 30000);
    page.close();
    await sleep(800);
    const rect = await webviewRect(ed);
    await enterFrame(rect);
    await walk("approval", "approval", { max: 20 });
    await shot("focus-approval");
    await withSurface(ed, "approval", (p) => p.eval("(() => { setTimeout(() => document.querySelector('button[data-choice=\"deny\"]')?.click(), 30); return true; })()"));
    await call;
  });
} finally {
  await close(ed);
  log.done();
}
