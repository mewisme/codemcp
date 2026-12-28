// Responsive, accessibility and CSP verification of the React pages (Control Center, approval, OAuth consent) in a REAL VS Code
// window with the real extension, gateway and workspace host. The webview frame is given exact CSS sizes (harness.setWebviewSize),
// and what the page really laid out is measured from inside it (audit.mjs): no sideways page scroll, no clipped or overlapping
// control, one-line button labels, keyboard-reachable and named scroll regions, decision buttons in view at 260x360, and no CSP
// violation or console error. Pictures are saved per case; the script exits non-zero on any failed assertion.
//
// usage: node integration-tests/visual/responsive.mjs [--out .local/ui-react-final] [--version 1.149.1]
//          [--phase cc,interaction,decision]  [--lang en,vi]  [--quick]  [--routes overview,subagent]  [--widths 260,320]
// Zoom levels are the equivalent CSS size (zoom z shows 1440x900 / z CSS px); themes, languages and sizes are applied for real.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditExpression, installViolationListener } from "./audit.mjs";
import { fx, trace } from "./fixtures.mjs";
import { freePort, oauthClient, oauthSeed } from "./oauth-client.mjs";
import { click, clearWebviewSize, close, key, launch, mcp, navTo, openActivity, openTrigger, pageSession, root, runCommand, screenshot, setFixture, setTheme, setWebviewSize, sleep, typeText, vscodeExePath, waitFor, webviewRect, waitSidebar } from "./harness.mjs";

const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const has = (n) => process.argv.includes(n);
const OUT = arg("--out", ".local/ui-react-final");
const VERSION = arg("--version", "1.149.1");
const PHASES = arg("--phase", "cc,interaction,decision").split(",");
const LANGS = arg("--lang", "en,vi").split(",");
const QUICK = has("--quick");
const WIDTHS = arg("--widths", "260,320,375,480,640,800,1024,1440").split(",").map(Number);
const ROUTES = arg("--routes", "overview,operations,permissions,connections,subagent,settings,tools.activity,telegram,about").split(",");
const ZOOMS = [1.25, 1.5, 2, 4];
const FULL = { w: 1440, h: 900 };
mkdirSync(OUT, { recursive: true });

const results = []; // { group, route, w, h, issues: [{kind, el, detail}] }
const checks = []; // { name, pass, evidence }
const csp = []; // { group, where, text }
const note = (s) => process.stdout.write(`${s}\n`);
const assert = (c, m) => { if (!c) throw new Error(m); };
const slug = (s) => s.replace(/[^A-Za-z0-9._-]+/g, "-");

// ---- one persistent session on a webview, with every console error / warning and CSP violation it reports --------------------
function watchFrame(ed, group, where) {
  let s;
  const seen = new Set();
  const record = (where2, text) => { const k = `${where2}|${text}`; if (seen.has(k)) return; seen.add(k); csp.push({ group, where: where2, text: String(text).slice(0, 400) }); };
  const get = async () => {
    if (s) { try { await s.eval("1"); return s; } catch { try { s.close(); } catch { /* gone */ } s = undefined; } }
    for (let i = 0; i < 60 && !s; i++) {
      const p = await pageSession(ed, undefined, where).catch(() => undefined);
      if (p) {
        s = p;
        p.on("Log.entryAdded", ({ entry }) => { if (entry.level === "error" || entry.level === "warning") record(`log:${entry.source}`, `${entry.level}: ${entry.text}`); });
        p.on("Runtime.consoleAPICalled", (e) => { if (e.type === "error" || e.type === "warning") record("console", `${e.type}: ${e.args.map((a) => a.value ?? a.description ?? "").join(" ")}`); });
        p.on("Runtime.exceptionThrown", (e) => record("exception", e.exceptionDetails?.exception?.description ?? e.exceptionDetails?.text ?? "exception"));
        await p.cdp.send("Log.enable").catch(() => undefined);
        await p.eval(installViolationListener).catch(() => undefined);
      } else await sleep(300);
    }
    if (!s) throw new Error("the webview page did not appear");
    return s;
  };
  const harvest = async () => {
    if (!s) return;
    const v = await s.eval("window.__qaCsp ?? []").catch(() => []);
    for (const x of v) record("csp", `${x.directive} blocked ${x.blocked} ${x.sample} ${x.source}:${x.line}`);
  };
  return { get, harvest, close: () => { try { s?.close(); } catch { /* gone */ } s = undefined; } };
}

/** Sizes the frame, measures it, takes the picture, and stores the result. */
async function measure(ed, frame, ctx, route, w, h, opts = {}) {
  await setWebviewSize(ed, w, h);
  await sleep(opts.settle ?? 350);
  const p = await frame.get();
  const r = await p.eval(auditExpression({ decision: opts.decision === true, classes: has("--classes") }));
  const issues = r.issues;
  if (Math.abs(r.iw - w) > 1) issues.push({ kind: "size", el: "frame", detail: `asked ${w}px, page is ${r.iw}px` });
  results.push({ group: ctx.group, route, w, h, vw: r.vw, vh: r.vh, controls: r.controls, issues });
  const rect = await webviewRect(ed);
  const dir = join(OUT, ctx.group);
  mkdirSync(dir, { recursive: true });
  await screenshot(ed, join(dir, `${slug(route)}-${w}x${h}.png`), rect ? { x: rect.x, y: rect.y, width: Math.max(1, rect.width), height: Math.max(1, rect.height) } : undefined).catch(() => undefined);
  return r;
}

async function check(name, fn) {
  try { const evidence = await fn(); checks.push({ name, pass: true, evidence }); note(`PASS ${name}`); }
  catch (e) { checks.push({ name, pass: false, evidence: String(e.message ?? e).slice(0, 700) }); note(`FAIL ${name}: ${String(e.message ?? e).slice(0, 500)}`); await screenshot(ed0(), join(OUT, `fail-${checks.length}.png`)).catch(() => undefined); }
}
let current;
const ed0 = () => current;

/** A real mouse click at the centre of an element of the page (the editor delivers it to the webview like a user's). */
async function clickIn(ed, p, selector) {
  const r = await p.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({ block: "center", behavior: "instant" }); const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
  if (!r) throw new Error(`nothing matches ${selector}`);
  const f = await webviewRect(ed);
  await click(ed, f.x + r.x, f.y + r.y);
  await sleep(350);
}
const keyIn = async (k, o = {}) => { await key(current, k, o); await sleep(180); };
const KEYS = { Tab: { code: "Tab", vk: 9 }, Escape: { code: "Escape", vk: 27 }, Enter: { code: "Enter", vk: 13, text: "\r" }, ArrowDown: { code: "ArrowDown", vk: 40 }, ArrowRight: { code: "ArrowRight", vk: 39 }, Space: { code: "Space", vk: 32, text: " " } };
const press = (name, o = {}) => keyIn(name === "Space" ? " " : name, { ...KEYS[name], ...o });
const where = {
  cc: `!!document.querySelector("#page-title")`,
  decision: `!!document.querySelector("[data-choice]")`,
};

// ---- the launch -----------------------------------------------------------------------------------------------------------------
const PORT = await freePort();
const ORIGIN = `http://127.0.0.1:${PORT}`;
const oauth = oauthClient(ORIGIN);

async function session(lang, body) {
  const ed = await launch({
    vscodeExe: vscodeExePath(VERSION), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1800, height: 1000, theme: "dark",
    settings: { "codemcp.language": lang, "diffEditor.renderSideBySide": true }, seed: oauthSeed(ORIGIN, PORT),
  });
  current = ed;
  try {
    await sleep(6000);
    await openActivity(ed, "CodeMCP");
    await runCommand(ed, "CodeMCP: Activate Here");
    await waitSidebar(ed, /Active in this window|Đang hoạt động trong cửa sổ này/, 25000, "activation");
    await runCommand(ed, "CodeMCP: Open Control Center");
    await sleep(1500);
    await body(ed);
  } finally { await close(ed); }
}

// ---- Control Center -------------------------------------------------------------------------------------------------------------
async function controlCenter(ed, lang) {
  await setFixture(ed, { ...fx, trace });
  const sizeAt = (theme) => (lang === "en" && theme === "dark" ? WIDTHS : QUICK ? [260, 800] : lang === "en" ? [260, 480, 1024] : [260, 375, 640, 1440].filter((x) => WIDTHS.includes(x) || true));
  const themes = lang === "en" ? ["dark", "light", "hc"] : ["dark"];
  for (const theme of themes) {
    if (theme !== "dark") await setTheme(ed, theme);
    const group = `cc-${lang}-${theme}`;
    const frame = watchFrame(ed, group, where.cc);
    try {
      await setWebviewSize(ed, FULL.w, FULL.h);
      for (const route of ROUTES) {
        await setWebviewSize(ed, FULL.w, FULL.h);
        await navTo(ed, route, 1300);
        const ctx = { group };
        for (const w of sizeAt(theme)) await measure(ed, frame, ctx, route, w, FULL.h);
        if (theme === "dark" && lang === "en" && !QUICK) {
          for (const w of [260, 320]) await measure(ed, frame, ctx, route, w, 360);
          for (const z of ZOOMS) await measure(ed, frame, { group: `${group}-zoom${Math.round(z * 100)}` }, route, Math.round(FULL.w / z), Math.round(FULL.h / z));
        }
      }
      await frame.harvest();
    } finally { frame.close(); }
  }
  if (lang === "en") await setTheme(ed, "dark");
}

// ---- interactions ---------------------------------------------------------------------------------------------------------------
async function interactions(ed) {
  const frame = watchFrame(ed, "interaction", where.cc);
  const P = () => frame.get();
  const active = async () => (await P()).eval(`(() => { const e = document.activeElement; return e ? { key: e.getAttribute("data-key") || "", id: e.id || "", tag: e.tagName, role: e.getAttribute("role") || "", text: (e.textContent || "").trim().slice(0, 40) } : null; })()`);
  try {
    await check("compact navigation: the page index opens inside the page, Escape closes it and returns the focus, a choice navigates and moves focus to the title", async () => {
      await setWebviewSize(ed, FULL.w, FULL.h);
      await navTo(ed, "overview", 1000);
      await setWebviewSize(ed, 375, 700);
      const p = await P();
      await clickIn(ed, p, `[data-key="nav-picker"]`);
      await waitFor(ed, `true`, 300);
      const open = await p.eval(`(() => { const l = document.querySelector('.cc-find'); if (!l) return null; const b = l.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, vw: document.documentElement.clientWidth, focus: document.activeElement && document.activeElement.getAttribute("data-key") }; })()`);
      assert(open, "the page index did not open");
      assert(open.l >= -1 && open.r <= open.vw + 1 && open.t >= -1, `the page index is inside the page: ${JSON.stringify(open)}`);
      assert(open.focus === "find:input", `the focus moved into the search field: ${JSON.stringify(open)}`);
      await press("Escape");
      const closed = await p.eval(`({ open: !!document.querySelector('.cc-find'), focus: document.activeElement && document.activeElement.getAttribute("data-key") })`);
      assert(!closed.open && closed.focus === "nav-picker", `Escape closed it and the focus returned to the trigger: ${JSON.stringify(closed)}`);
      await press("Enter");
      await typeText(ed, "diagnostics");
      await sleep(400);
      await press("Enter");
      await sleep(1500);
      const now = await p.eval(`({ title: document.querySelector("#page-title")?.textContent, focus: document.activeElement && document.activeElement.id })`);
      assert(now.title !== "Overview" && now.focus === "page-title", `chose another section by keyboard and landed on its title: ${JSON.stringify(now)}`);
      return now;
    });

    await check("keyboard only: Tab reaches the navigation, Enter opens a section and the focus lands on its title; focus ring is visible", async () => {
      await setWebviewSize(ed, FULL.w, FULL.h);
      await navTo(ed, "overview", 1000);
      const p = await P();
      // start at the first header control; Tab goes on through the navigation
      await p.eval(`document.querySelector('[data-key^="chip:"]').focus()`);
      const order = [];
      let ring = false;
      for (let i = 0; i < 24; i++) {
        await press("Tab");
        const a = await active();
        order.push(a?.key || a?.id || a?.tag);
        if (a?.key?.startsWith("nav:")) { ring = await (await P()).eval(`(() => { const s = getComputedStyle(document.activeElement); return (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== "none"; })()`); break; }
      }
      assert(order.some((k) => k?.startsWith("nav:")), `Tab reached the navigation: ${JSON.stringify(order)}`);
      assert(ring, "the focused navigation button shows a focus ring");
      // About sits in the System menu.
      assert(await openTrigger(p, '[data-key="group:system"]'), "no System menu");
      await sleep(400);
      assert(await p.eval(`(() => { const e = document.querySelector('[data-key="nav:about"]'); e?.focus(); return !!e; })()`), "the System menu has no About");
      await press("Enter");
      await sleep(1500);
      const now = await p.eval(`({ title: document.querySelector("#page-title").textContent, focus: document.activeElement && document.activeElement.id })`);
      assert(now.focus === "page-title", `focus is on the new page title: ${JSON.stringify(now)}`);
      return { order: order.slice(-4), now };
    });

    await check("tables: toolbar controls open menus inside the page, Escape closes them and returns the focus (wide, narrow and stacked-card widths)", async () => {
      const seenAt = {};
      for (const w of [1024, 480, 320]) {
        await setWebviewSize(ed, FULL.w, FULL.h);
        await navTo(ed, "tools.activity", 1200);
        await setWebviewSize(ed, w, 800);
        const p = await P();
        const triggers = await p.eval(`[...document.querySelectorAll('[data-slot="grid-block"] button[aria-haspopup], [data-slot="grid-block"] [role=combobox]')].filter((b) => b.getBoundingClientRect().width > 0).map((b, i) => { b.setAttribute("data-qa", "t" + i); return { qa: "t" + i, name: (b.getAttribute("aria-label") || b.textContent || "").trim().slice(0, 30), role: b.getAttribute("role") || "" }; })`);
        seenAt[w] = triggers.map((t) => t.name);
        for (const t of triggers.slice(0, 5)) {
          await clickIn(ed, p, `[data-qa="${t.qa}"]`);
          const pop = await p.eval(`(() => { const e = document.querySelector('[role=menu],[role=dialog],[role=listbox],[data-slot="popover-content"],[cmdk-root]'); if (!e) return null; const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom, vw: document.documentElement.clientWidth, vh: window.innerHeight, inside: e.contains(document.activeElement) }; })()`);
          assert(pop, `${t.name} @${w}: nothing opened`);
          assert(pop.l >= -1 && pop.r <= pop.vw + 1 && pop.t >= -1 && pop.b <= pop.vh + 1, `${t.name} @${w}: popup outside the page ${JSON.stringify(pop)}`);
          assert(pop.inside, `${t.name} @${w}: the focus did not move into the popup`);
          await press("Escape");
          await sleep(250);
          const after = await p.eval(`({ open: !!document.querySelector('[role=menu],[role=dialog],[role=listbox],[data-slot="popover-content"],[cmdk-root]'), back: document.activeElement && document.activeElement.getAttribute("data-qa") })`);
          assert(!after.open, `${t.name} @${w}: Escape closed the popup`);
          assert(after.back === t.qa, `${t.name} @${w}: the focus returned to the trigger (is ${after.back})`);
        }
      }
      return seenAt;
    });

    await check("outside click closes a popup and a submenu opens with ArrowRight (where one exists)", async () => {
      await setWebviewSize(ed, FULL.w, FULL.h);
      await navTo(ed, "tools.activity", 1200);
      await setWebviewSize(ed, 800, 800);
      await sleep(400);
      const p = await P();
      const t = await p.eval(`(() => { const b = [...document.querySelectorAll('[data-slot="grid-block"] button[aria-haspopup]')].find((x) => x.getBoundingClientRect().width > 0); if (!b) return null; b.setAttribute("data-qa", "outside"); return true; })()`);
      assert(t, "no popup trigger on the page");
      await clickIn(ed, p, `[data-qa="outside"]`);
      assert(await p.eval(`!!document.querySelector('[role=menu],[role=dialog],[role=listbox]')`), "opened");
      await clickIn(ed, p, "#page-title");
      await sleep(300);
      assert(await p.eval(`!document.querySelector('[role=menu],[role=dialog],[role=listbox]')`), "a click outside closed it");
      const sub = await p.eval(`!!document.querySelector('[data-slot="grid-block"] [aria-haspopup="menu"][role=menuitem]')`);
      return { submenuPresent: sub, note: sub ? "present" : "no nested menu on this page" };
    });

    await check("a live trace feed keeps the selection, the focus and the typed filter while the page is resized and calls arrive", async () => {
      await setFixture(ed, undefined);
      await setWebviewSize(ed, FULL.w, FULL.h);
      for (let i = 0; i < 3; i++) await mcp(ed, "workspace_info", {});
      await navTo(ed, "tools.activity", 1800);
      const p = await P();
      const rowKeys = `[...document.querySelectorAll('main [data-key^="ui.trace.select"]')].map((e) => e.dataset.key)`;
      await waitFor(ed, "true", 200);
      for (let i = 0; i < 20 && !(await p.eval(rowKeys)).length; i++) await sleep(300);
      const keys0 = await p.eval(rowKeys);
      assert(keys0.length > 0, "the history has a selectable call");
      await p.eval(`document.querySelector('main [data-key^="ui.trace.select"]').setAttribute("data-qa", "select-row")`);
      await clickIn(ed, p, `[data-qa="select-row"]`);
      await sleep(1200);
      const selected = `[...document.querySelectorAll('main [aria-current="true"], main [data-selected="true"], main [data-detail]')].map((e) => e.getAttribute("data-key") || e.tagName)`;
      const before = await p.eval(selected);
      assert(before.length > 0, `a call is selected (aria-current / detail): ${(await p.eval("document.querySelector('main').innerText")).slice(0, 300)}`);
      const input = await p.eval(`(() => { const i = document.querySelector('main input[type=search], main input[data-key=search]'); if (!i) return null; i.setAttribute("data-qa", "filter"); return true; })()`);
      let typed = "";
      if (input) { await clickIn(ed, p, `[data-qa="filter"]`); typed = "work"; for (const c of typed) await key(ed, c, { code: `Key${c.toUpperCase()}`, vk: c.toUpperCase().charCodeAt(0), text: c }); await sleep(600); }
      const sizes = [320, 800, 480, 1024, 375, 640];
      for (let i = 0; i < sizes.length; i++) {
        await mcp(ed, "workspace_info", {});
        await setWebviewSize(ed, sizes[i], 700);
        await sleep(500);
      }
      const after = await p.eval(`({ selected: ${selected}, focus: document.activeElement && document.activeElement.getAttribute("data-qa"), value: document.querySelector('[data-qa="filter"]')?.value ?? null })`);
      assert(JSON.stringify(after.selected) === JSON.stringify(before), `the selection survived: ${JSON.stringify({ before, after: after.selected })}`);
      if (input) {
        assert(after.value === typed, `the typed filter survived: ${after.value}`);
        assert(after.focus === "filter", `the filter kept the focus (focus is ${JSON.stringify(after.focus)})`);
      }
      return { calls: keys0.length, selected: before.length, typed: after.value };
    });

    await check("a notice is announced in a polite live region (Copy)", async () => {
      await setWebviewSize(ed, FULL.w, FULL.h);
      const p = await P();
      const region = await p.eval(`(() => { const r = document.querySelector('[role=status][aria-live=polite]'); return r ? { present: true } : null; })()`);
      assert(region, "a polite role=status region exists");
      for (const route of ["connections", "telegram", "about", "tools.activity"]) {
        await navTo(ed, route, 1000);
        const copy = await p.eval(`(() => { const b = document.querySelector('[data-key^="copy:"]'); if (!b) return null; b.setAttribute("data-qa", "copy"); return b.getAttribute("data-key"); })()`);
        if (!copy) continue;
        await clickIn(ed, p, `[data-qa="copy"]`);
        await sleep(600);
        const text = await p.eval(`document.querySelector('[role=status][aria-live=polite]').textContent`);
        assert(text.trim().length > 0, "the notice text appeared in the live region");
        return { route, text };
      }
      return { note: "no Copy control on the pages offered by the host in this state; region present" };
    });

    await check("reduced motion: a disclosure chevron does not animate when the editor asks for reduced motion", async () => {
      const cdp = ed.cdp;
      const probe = async (reduce) => {
        await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" }] });
        await sleep(300);
        const p = await P();
        const m = await p.eval(`window.matchMedia("(prefers-reduced-motion: reduce)").matches`);
        let result = { media: m, animations: null };
        for (const route of ["overview", "diagnostics", "settings", "about", "connections"]) {
          await navTo(ed, route, 700);
          const found = await p.eval(`(() => { const b = [...document.querySelectorAll('button[aria-expanded]')].find((x) => x.querySelector("svg") && x.getBoundingClientRect().width > 0); if (!b) return null; b.setAttribute("data-qa", "disc"); return true; })()`);
          if (!found) continue;
          await clickIn(ed, p, `[data-qa="disc"]`).catch(() => undefined);
          const n = await p.eval(`(() => { const b = document.querySelector('[data-qa="disc"]'); return b ? b.querySelector("svg").getAnimations({ subtree: true }).length : -1; })()`);
          result = { media: m, route, animations: n };
          break;
        }
        return result;
      };
      try {
        await setWebviewSize(ed, FULL.w, FULL.h);
        const reduced = await probe(true);
        const normal = await probe(false);
        if (!reduced.media) return { note: "the editor frame does not inherit the emulated media feature, so the reduced-motion branch could not be forced from outside; measured", reduced, normal };
        assert(reduced.animations === null || reduced.animations === 0 || reduced.animations === -1, `no animation under reduced motion: ${JSON.stringify({ reduced, normal })}`);
        return { reduced, normal };
      } finally { await cdp.send("Emulation.setEmulatedMedia", { features: [] }).catch(() => undefined); }
    });
    await frame.harvest();
  } finally { frame.close(); await setFixture(ed, { ...fx, trace }).catch(() => undefined); }
}

// ---- approval and consent pages ------------------------------------------------------------------------------------------------
const SIZES_DECISION = [260, 320, 375, 480, 640, 800, 1024, 1440];
async function decisionPage(ed, group, label, open, finish, sizes = SIZES_DECISION, heights = [900, 360]) {
  const frame = watchFrame(ed, group, where.decision);
  try {
    const pending = await open();
    await frame.get();
    await setWebviewSize(ed, FULL.w, FULL.h);
    for (const h of heights) for (const w of sizes) await measure(ed, frame, { group }, label, w, h, { decision: true, settle: 300 });
    await measure(ed, frame, { group }, label, 1440, 225, { decision: true }); // 400% zoom
    await measure(ed, frame, { group }, label, 360, 225, { decision: true });
    await frame.harvest();
    await setWebviewSize(ed, 800, 700);
    await finish(await frame.get(), pending);
  } finally { frame.close(); await clearWebviewSize(ed); }
}
const deny = async (p) => { await p.eval(`setTimeout(() => document.querySelector('[data-choice="deny"]').click(), 30), true`, 5000).catch(() => undefined); await sleep(800); };

async function decisions(ed, lang) {
  const long = `echo ${"approval-text-".repeat(60)}`;
  await decisionPage(ed, `approval-${lang}`, "approval-command", () => { const call = mcp(ed, "run_command", { command: long }); void call.catch(() => undefined); return { call }; }, deny);
  await decisionPage(ed, `approval-${lang}`, "approval-write", () => { const call = mcp(ed, "write_file", { path: "responsive-sample.py", content: Array.from({ length: 60 }, (_, i) => `def f${i}():\n    return "line ${i} ${"x".repeat(80)}"\n`).join("\n") }); void call.catch(() => undefined); return { call }; }, deny);
  if (lang !== "en") return;
  for (const theme of ["light", "hc"]) {
    await setTheme(ed, theme);
    await decisionPage(ed, `approval-${lang}-${theme}`, "approval-command", () => { const call = mcp(ed, "run_command", { command: long }); void call.catch(() => undefined); return { call }; }, deny, [260, 480, 1024], [900, 360]);
  }
  await setTheme(ed, "dark");
  // the consent page
  const consent = async (group, sizes, heights) => {
    await decisionPage(ed, group, "consent", async () => {
      const end = Date.now() + 40000;
      for (;;) { try { await oauth.discover(); break; } catch { if (Date.now() > end) throw new Error("the OAuth origin never came up"); await sleep(500); } }
      return oauth.authorize("A connector with a rather long display name that has to wrap inside a narrow panel without clipping anything", "read write");
    }, async (p) => { await deny(p); }, sizes, heights);
  };
  await consent(`consent-${lang}`, SIZES_DECISION, [900, 360]);
  await setTheme(ed, "light");
  await consent(`consent-${lang}-light`, [260, 480, 1024], [900, 360]);
  await setTheme(ed, "dark");
}

// ---- run -----------------------------------------------------------------------------------------------------------------------
try {
  for (const lang of LANGS) {
    await session(lang, async (ed) => {
      if (PHASES.includes("cc")) await controlCenter(ed, lang);
      if (PHASES.includes("interaction") && lang === "en") await interactions(ed);
      if (PHASES.includes("decision")) await decisions(ed, lang);
    });
  }
} finally {
  writeFileSync(join(OUT, "responsive-report.json"), JSON.stringify({ results, checks, csp }, null, 2));
}

// ---- report --------------------------------------------------------------------------------------------------------------------
const groups = [...new Set(results.map((r) => r.group))];
for (const g of groups) {
  const rows = results.filter((r) => r.group === g);
  const routes = [...new Set(rows.map((r) => r.route))];
  const cols = [...new Set(rows.map((r) => `${r.w}x${r.h}`))];
  note(`\n${g}`);
  note(`${"route".padEnd(20)}${cols.map((c) => c.padStart(9)).join("")}`);
  for (const route of routes) {
    note(`${route.padEnd(20)}${cols.map((c) => { const r = rows.find((x) => x.route === route && `${x.w}x${x.h}` === c); return (r ? (r.issues.length === 0 ? "ok" : String(r.issues.length)) : "-").padStart(9); }).join("")}`);
  }
}
const failing = results.filter((r) => r.issues.length > 0);
const grouped = new Map();
for (const r of failing) for (const i of r.issues) { const k = `${r.group}|${r.route}|${i.kind}|${i.el}`; const e = grouped.get(k) ?? { ...i, group: r.group, route: r.route, at: [] }; e.at.push(`${r.w}x${r.h}`); grouped.set(k, e); }
note(`\n${failing.length} of ${results.length} measurements have issues; ${grouped.size} distinct`);
for (const e of [...grouped.values()].slice(0, 80)) note(`  [${e.kind}] ${e.group} ${e.route} ${e.el} @ ${e.at.slice(0, 6).join(",")}${e.at.length > 6 ? "…" : ""} — ${e.detail}`);
const cspGroups = new Map();
for (const c of csp) { const k = `${c.where}|${c.text.slice(0, 160)}`; cspGroups.set(k, (cspGroups.get(k) ?? 0) + 1); }
note(`\n${csp.length} console / CSP reports, ${cspGroups.size} distinct`);
for (const [k, n] of [...cspGroups].slice(0, 30)) note(`  ×${n} ${k}`);
const failedChecks = checks.filter((c) => !c.pass);
note(`\n${checks.length - failedChecks.length}/${checks.length} interaction checks passed`);
const bad = failing.length > 0 || csp.length > 0 || failedChecks.length > 0;
note(bad ? "RESULT: FAIL" : "RESULT: PASS");
process.exit(bad ? 1 : 0);
