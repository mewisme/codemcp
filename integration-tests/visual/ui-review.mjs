// The visual record of every CodeMCP surface in a real VS Code window: Control Center routes, tabs, overlays, long pages
// (scroll segments), sidebar widths, webview widths and state fixtures. Every image is listed in manifest.json with what was
// asserted before it was taken. Fixtures are labelled as fixtures; everything renders through the real extension.
//
// usage: node integration-tests/visual/ui-review.mjs --out .local/ui-review/<stamp> [--version 1.151.1] [--only <regex>]
//        [--locales en,vi] [--themes dark,light] [--passes routes,states,overlays,widths,hc,sidebar]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { ccPage, clearWebviewSize, close, evaluate, key, launch, openTrigger, openActivity, pageSession, root, runCommand, screenshot, setFixture, setSidebarWidth, setTheme, setWebviewSize, sleep, vscodeExePath, webviewRect } from "./harness.mjs";
import { bunReady, fx, noEndpoints, NOW, rich, richKernels, richPending, rtBase, subagentStatus } from "./fixtures.mjs";
import { CSP, GEOMETRY } from "./checks.mjs";
import { GROUP, goto as gotoRoute, inPage as inPageOf, press as pressOn, sectionTabs as sectionTabsOf, settle } from "./nav.mjs";

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const OUT = arg("--out");
if (!OUT) throw new Error("--out is required");
const VERSION = arg("--version", "1.151.1");
const ONLY = arg("--only") ? new RegExp(arg("--only")) : undefined;
const LOCALES = arg("--locales", "en,vi").split(",");
const THEMES = arg("--themes", "dark,light").split(",");
const PASSES = arg("--passes", "compare,routes,states,overlays,widths,hc,sidebar").split(",");
const WIDTH = Number(arg("--webview-width", "850"));

const screen = execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "integration-tests/visual/window.ps1")], { encoding: "utf8" }).trim().split(" ").map(Number);
const [workX, workY, , workH, dpi] = screen;
const OUTER = { width: Math.min(1440, WIDTH + 48 + 320), height: workH };

const build = { head: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(), dist: createHash("sha256").update(readFileSync(join(root, "extensions/codemcp/dist/app/control-center.js"))).update(readFileSync(join(root, "extensions/codemcp/dist/extension.js"))).digest("hex").slice(0, 16) };

const manifestPath = join(OUT, "manifest.json");
const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : { screen: { workArea: { x: workX, y: workY, height: workH }, dpi }, captures: [], failures: [] };
manifest.skipped ??= [];
manifest.geometry ??= [];
manifest.behaviour ??= [];
// The manifest keeps earlier runs: the exit code counts only what this one adds.
const earlier = { failures: manifest.failures.length, geometry: manifest.geometry.length, behaviour: manifest.behaviour.length };
const fail = (what, error) => { console.log("FAIL", what, String(error?.message ?? error)); manifest.failures.push({ what, error: String(error?.message ?? error) }); };
const save = () => { mkdirSync(OUT, { recursive: true }); writeFileSync(manifestPath, JSON.stringify(manifest, null, 1)); };

const BOARD = { overview: 1, connections: 2, subagent: 3, operations: 4, runtimes: 5, settings: 7, permissions: 8, browser: 9, telegram: 10, diagnostics: 11, "tools.activity": 12, plans: 13, authentication: 14, approval: 15, about: 16, whatsNew: 17, viewer: 18 };
const ROUTES = Object.keys(GROUP);
const slug = (s) => String(s).replace(/[^A-Za-z0-9.-]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "default";

const pngSize = (buf) => (buf.subarray(1, 4).toString() === "PNG" ? { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) } : undefined);

let ed;
let ctx = { theme: "dark", locale: "en" };

/** Takes the window shot and, when `view`, the webview-only shot; verifies both and records them. */
async function record(meta, { view = true, segment = 1 } = {}) {
  const rect = view ? await webviewRect(ed) : undefined;
  const folder = join(OUT, meta.overlay ? "overlays" : "screens", meta.surface, meta.route ?? "x", meta.tab ?? "main");
  const stem = [meta.surface, meta.route, meta.tab, meta.state, meta.overlay, ctx.theme, ctx.locale, `w${String(meta.webview?.width ?? 0).padStart(4, "0")}`].filter(Boolean).map(slug).join("__");
  // `--view-only` keeps one image per state: the webview itself (the window shot only when there is no webview).
  const shots = [["window", undefined], ["view", rect && { x: rect.x, y: rect.y, width: rect.width, height: rect.height }]];
  for (const [kind, clip] of process.argv.includes("--view-only") && rect ? shots.slice(1) : shots) {
    if (kind === "view" && !clip) continue;
    const file = join(folder, `${stem}__${kind}__s${String(segment).padStart(2, "0")}.png`);
    await screenshot(ed, file, clip);
    const buf = readFileSync(file);
    const size = pngSize(buf);
    const verified = !!size && size.width > 50 && buf.length > 3000;
    const name = relative(OUT, file).replace(/\\/g, "/");
    manifest.captures = manifest.captures.filter((c) => c.file !== name);
    manifest.captures.push({ file: name, kind, segment, ...meta, board: meta.board ?? BOARD[meta.route], theme: ctx.theme, locale: ctx.locale, outer: OUTER, dpr: 1, zoom: 0, image: size, sha256: createHash("sha256").update(buf).digest("hex"), time: new Date().toISOString(), build, verified });
  }
}

const press = (selector, options) => pressOn(ed, selector, options);
const goto = (route) => gotoRoute(ed, route);
const sectionTabs = () => sectionTabsOf(ed);
const inPage = (expr) => inPageOf(ed, expr);

const info = (p) => p.eval(`(() => ({ cls: document.querySelector('main')?.className ?? '', h1: document.querySelector('#page-title')?.textContent ?? '', width: window.innerWidth, height: window.innerHeight, total: document.scrollingElement.scrollHeight, tab: [...document.querySelectorAll('main .cc-tabs [data-state="active"]')].map((e) => e.getAttribute('data-key')).join(',') }))()`);

/** Every scroll segment of the page (and of inner scrollers), top to bottom with about 18% overlap. */
async function capturePage(meta) {
  const p = await ccPage(ed);
  try {
    await p.eval(`(() => { document.scrollingElement.scrollTop = 0; document.activeElement?.blur(); return 1; })()`);
    await settle(p);
    const i = await info(p);
    if (meta.route && !i.cls.includes(`page-${meta.route.replace(/\./g, "-")}`)) throw new Error(`expected route ${meta.route}, page is ${i.cls}`);
    const m = { ...meta, webview: { width: i.width, height: i.height }, heading: i.h1, total: i.total };
    const step = Math.max(200, Math.round(i.height * 0.82));
    const offsets = [0];
    for (let o = step; o < i.total - i.height; o += step) offsets.push(o);
    if (i.total - i.height > 8) offsets.push(i.total - i.height);
    for (let s = 0; s < offsets.length; s++) {
      await p.eval(`(() => { document.scrollingElement.scrollTop = ${offsets[s]}; return 1; })()`);
      await sleep(150);
      await record({ ...m, offset: offsets[s], segments: offsets.length, scrollContainer: "document" }, { segment: s + 1 });
    }
    await p.eval(`(() => { document.scrollingElement.scrollTop = 0; return 1; })()`);
    const inner = await p.eval(`[...document.querySelectorAll('main *')].map((e, i) => ({ e, i })).filter(({ e }) => /(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 24 && e.clientHeight > 80).map(({ e }, k) => { e.setAttribute('data-qa-scroller', String(k)); return { k, total: e.scrollHeight, client: e.clientHeight }; })`);
    for (const sc of inner) {
      let n = 0;
      for (let o = Math.round(sc.client * 0.82); ; o += Math.round(sc.client * 0.82)) {
        const at = Math.min(o, sc.total - sc.client);
        await p.eval(`(() => { const e = document.querySelector('[data-qa-scroller="${sc.k}"]'); e.scrollIntoView({ block: 'nearest' }); e.scrollTop = ${at}; return 1; })()`);
        await sleep(150);
        await record({ ...m, state: `${m.state ?? "populated"}-inner${sc.k}`, offset: at, total: sc.total, scrollContainer: `inner ${sc.k}` }, { segment: ++n });
        if (at >= sc.total - sc.client) break;
      }
      await p.eval(`(() => { document.querySelector('[data-qa-scroller="${sc.k}"]').scrollTop = 0; return 1; })()`);
    }
  } finally { p.close(); }
}

async function routePass(state, routes = ROUTES) {
  for (const route of routes) {
    const tag = `${route} ${state} ${ctx.theme} ${ctx.locale}`;
    if (ONLY && !ONLY.test(tag)) continue;
    try {
      await goto(route);
      // Plans shows its sections once a plan is open.
      if (route === "plans") await press("main .cc-row-hit");
      const tabs = await sectionTabs();
      // The section a person left open last is remembered: start from the first one and say which is captured.
      if (tabs.length) await press(`[data-key="${tabs[0]}"]`);
      await capturePage({ surface: GROUP[route], route, tab: tabs.length ? tabs[0].split(":").pop() : "main", state, source: "real VS Code + fixture" });
      for (const t of tabs.slice(1)) {
        await press(`[data-key="${t}"]`);
        await capturePage({ surface: GROUP[route], route, tab: t.split(":").pop(), state, source: "real VS Code + fixture" });
      }
      if (tabs.length) await press(`[data-key="${tabs[0]}"]`, { wait: 400 });
      console.log("ok", tag);
    } catch (e) { fail(tag, e); }
    save();
  }
}

const base = { ...rich, runtimes: { ...rtBase, kernels: richKernels, pending: richPending } };
const STATES = {
  "gateway-down": { routes: ["overview", "diagnostics", "operations"], fixture: { snapshot: { link: { state: "failed", reason: "the gateway process exited (code 3)" } }, subagent: null, subagentRuns: null, subagentError: "this window is not attached to the gateway yet", info: null } },
  "blocked-unsupported": { routes: ["overview", "browser"], fixture: { snapshot: { coordination: { state: "blocked", role: "nobody", holderLabel: null, generation: 3, blockedReason: "unfinishedWrite", youId: "x", windows: [] } }, browserHub: { profiles: [], sessions: [], limits: undefined, status: undefined, camoufox: { id: "camoufox", state: "unsupported", unsupportedReason: "no Camoufox build exists for this platform" } } } },
  "tunnel-authfailed": { routes: ["connections", "overview"], fixture: { ...fx, snapshot: { openai: { enabled: true, tunnelId: "tun_demo", hasCredential: true, state: "authFailed", rejectedStatus: 401 }, cloudflare: { namedEnabled: false, hasNamedToken: true, named: { configured: false }, quick: { configured: true, state: "starting" } } } } },
  empty: { routes: ["overview", "subagent", "operations", "tools.memory", "tools.skills", "plans", "browser"], fixture: { subagent: subagentStatus("no_endpoint"), subagentRuns: { runs: [], dropped: 0 }, endpoints: noEndpoints, memory: [], plans: [], skills: { list: [], problems: [] } } },
  "runtimes-downloading": { routes: ["runtimes"], fixture: { ...fx, runtimes: { ...rtBase, kernels: [], assets: [{ ...bunReady, state: "downloading", active: undefined, previous: undefined, provenance: undefined, installedCount: 0, progress: { phase: "downloading", receivedBytes: 31_000_000, totalBytes: 98_000_000, bytesPerSecond: 4_200_000 }, can: { retry: "busy", reinstall: "busy", cleanup: "busy" } }], runtimes: [rtBase.runtimes[0], { runtime: "bun", state: "provisioning", reason: "the JavaScript runtime is being installed" }], pending: [{ id: "bun", summary: "Installing bun", state: "running", startedAt: NOW - 8000 }] } } },
  "runtimes-offline": { routes: ["runtimes"], fixture: { ...fx, runtimes: { ...rtBase, kernels: [], assets: [{ ...bunReady, state: "failed", offline: true, active: undefined, previous: undefined, provenance: undefined, installedCount: 0, error: { code: "network", message: "GitHub could not be reached" }, can: { retry: null, reinstall: null, cleanup: null } }], runtimes: [{ runtime: "python", state: "unavailable", reason: "no Python 3.9 or newer was found", retryable: true }, { runtime: "bun", state: "unavailable", reason: "the JavaScript runtime is not installed and could not be downloaded (offline?)", retryable: true }] } } },
};

/** Menus, search, pickers, disclosures and confirmations: opened the way a person opens them, captured, then closed. */
async function overlayPass() {
  const escape = async () => { await key(ed, "Escape", { code: "Escape", vk: 27 }); await sleep(500); };
  const shot = async (route, overlay) => {
    const p = await ccPage(ed);
    let i;
    try { await settle(p); i = await info(p); } finally { p.close(); }
    await record({ surface: "overlays", route, state: "populated", overlay, webview: { width: i.width, height: i.height }, source: "real VS Code + fixture" });
  };
  await goto("overview");
  for (const g of ["work", "access", "integrations", "system"]) {
    try { if (await press(`[data-key="group:${g}"]`)) { await shot("overview", `menu-${g}`); await escape(); } } catch (e) { fail(`menu ${g}`, e); }
  }
  try {
    await press('[data-key="find:open"]');
    await shot("overview", "find-groups");
    const p = await ccPage(ed);
    try { await p.eval(`document.querySelector('[data-key="find:work"]').click()`); } finally { p.close(); }
    await sleep(600);
    await shot("overview", "find-group-work");
    await key(ed, "Escape", { code: "Escape", vk: 27 });
    await sleep(300);
    await ed.cdp.send("Input.insertText", { text: "tele" });
    await sleep(600);
    await shot("overview", "find-query");
    await ed.cdp.send("Input.insertText", { text: "zzzz" });
    await sleep(600);
    await shot("overview", "find-no-match");
    await escape();
  } catch (e) { fail("find a page", e); }
  for (const route of ROUTES) {
    const tag = `overlay ${route} ${ctx.theme} ${ctx.locale}`;
    if (ONLY && !ONLY.test(tag)) continue;
    try {
      await goto(route);
      const tabs = await sectionTabs();
      for (const t of tabs.length ? tabs : [undefined]) {
        if (t) await press(`[data-key="${t}"]`);
        const tab = t ? t.split(":").pop() : "main";
        const p = await ccPage(ed);
        let found;
        try {
          found = await p.eval(`(() => { let n = 0; const mark = (els, kind) => els.map((e) => { e.setAttribute('data-qa', kind + (++n)); return { sel: '[data-qa="' + kind + n + '"]', label: (e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 30) }; }); return {
            pickers: mark([...document.querySelectorAll('main [data-slot="select-trigger"]')].filter((e) => !e.closest('.cc-field-row')).slice(0, 3), 'picker'),
            disclosures: mark([...document.querySelectorAll('main .cc-disclosure-trigger')].slice(0, 6), 'disc'),
            dangers: mark([...document.querySelectorAll('main button.cc-link-danger, main [data-variant="destructive"]')].filter((e) => e.getAttribute('aria-disabled') !== 'true').slice(0, 2), 'danger'),
          }; })()`);
        } finally { p.close(); }
        for (const x of found.pickers) { if (await press(x.sel, { wait: 600 })) { await shot(route, `${tab}-picker-${slug(x.label)}`); await escape(); } }
        for (const x of found.disclosures) { if (await press(x.sel, { wait: 600 })) { await capturePage({ surface: "overlays", route, tab, state: "expanded", overlay: `disclosure-${slug(x.label)}`, source: "real VS Code + fixture" }); await press(x.sel, { wait: 300 }); } }
        for (const x of found.dangers) {
          if (!(await press(x.sel, { wait: 900 }))) continue;
          const d = await ccPage(ed);
          let open;
          try { open = await d.eval(`!!document.querySelector('[role="alertdialog"], [role="dialog"]')`); } finally { d.close(); }
          if (open) { await shot(route, `${tab}-confirm-${slug(x.label)}`); await escape(); }
          else await escape();
        }
      }
      console.log("ok", tag);
    } catch (e) { fail(tag, e); await escape().catch(() => undefined); }
    save();
  }
}

async function geometry(at) {
  const found = await inPage(GEOMETRY);
  found.push(...await inPage(CSP));
  manifest.geometry.push(...found.map((problem) => ({ ...at, problem, theme: ctx.theme, locale: ctx.locale })));
}

/** Design Review 02: every route and section once, then the layouts that change when narrow. */
async function reviewPass() {
  for (const route of ROUTES) {
    const tag = `dr2 ${route} ${ctx.theme} ${ctx.locale}`;
    if (ONLY && !ONLY.test(tag)) continue;
    try {
      await setWebviewSize(ed, 850, 700);
      await goto(route);
      if (route === "plans") await press("main .cc-row-hit");
      const tabs = await sectionTabs();
      for (const t of tabs.length ? tabs : [undefined]) {
        if (t) await press(`[data-key="${t}"]`);
        const tab = t ? t.split(":").pop() : "main";
        await capturePage({ surface: GROUP[route], route, tab, state: "populated", source: "real VS Code + fixture" });
        await geometry({ route, tab, width: 850 });
      }
      console.log("ok", tag);
    } catch (e) { fail(tag, e); }
    save();
  }
}

const NARROW = [["overview"], ["operations"], ["subagent", "runs"], ["subagent", "models"], ["subagent", "routing"], ["settings"], ["authentication"], ["permissions"], ["diagnostics"], ["connections"], ["runtimes", "kernels"], ["tools.activity"], ["browser", "profiles"], ["telegram", "accounts"], ["telegram", "notifications"], ["plans"]];

async function narrowPass(widths) {
  for (const [route, tab] of NARROW) {
    const tag = `narrow ${route} ${tab ?? ""} ${ctx.theme} ${ctx.locale}`;
    if (ONLY && !ONLY.test(tag)) continue;
    try {
      await setWebviewSize(ed, 850, 700);
      await goto(route);
      if (route === "plans") await press("main .cc-row-hit");
      const tabs = await sectionTabs();
      const want = tab ? tabs.find((t) => t.endsWith(`:${tab}`)) : tabs[0];
      if (want) await press(`[data-key="${want}"]`);
      for (const w of widths) {
        await setWebviewSize(ed, w, 700);
        await capturePage({ surface: "widths", route, tab: tab ?? "main", state: `w${w}`, source: "real VS Code, webview frame sized (emulated width)" });
        await geometry({ route, tab: tab ?? "main", width: w });
      }
      console.log("ok", tag);
    } catch (e) { fail(tag, e); }
    save();
  }
  await clearWebviewSize(ed);
}

/** The behaviours a still page cannot show: the unsaved header, menus and link hover. */
async function behaviourPass() {
  const shot = async (state, route) => { await capturePage({ surface: "behaviour", route, tab: "main", state, source: "real VS Code + fixture" }); };
  const check = async (name, problem) => { manifest.behaviour.push({ name, ok: !problem, ...(problem ? { problem } : {}), theme: ctx.theme, locale: ctx.locale }); if (problem) console.log("FAIL behaviour", name, problem); };
  await setWebviewSize(ed, 850, 700);
  try {
    await goto("settings");
    await press("main [data-slot=\"switch\"]");
    const dirty = await inPage(`(() => { const bar = document.querySelector('.cc-page-heading [data-dirty-actions]'); const h = document.querySelector('.cc-page-heading'); return { bar: !!bar, sticky: h ? getComputedStyle(h).position : '', save: !!bar?.querySelector('[data-key^="save:"]'), reset: (() => { const r = document.querySelector('[data-key^="reset:"]'); const s = r?.parentElement?.querySelector('[data-slot="switch"]'); return !r || !s || !!(r.compareDocumentPosition(s) & Node.DOCUMENT_POSITION_FOLLOWING); })() }; })()`);
    await check("settings save and cancel sit in the sticky page heading", dirty.bar && dirty.save && dirty.sticky === "sticky" ? "" : JSON.stringify(dirty));
    await check("reset comes immediately before its switch", dirty.reset ? "" : "order");
    await shot("dirty", "settings");
    await inPage(`document.scrollingElement.scrollTop = 600`);
    await sleep(300);
    const top = await inPage(`document.querySelector('.cc-page-heading [data-dirty-actions]')?.getBoundingClientRect().top ?? -1`);
    await check("save stays in sight after scrolling", top >= 0 && top < 160 ? "" : `top ${top}`);
    await press(".cc-page-heading [data-key^=\"cancel:\"]");
  } catch (e) { fail("behaviour settings", e); }
  try {
    await goto("diagnostics");
    await press("main .cc-page-actions [data-key^=\"menu:\"]");
    const menu = await inPage(`[...document.querySelectorAll('[role="menuitem"]')].map((e) => e.textContent.trim())`);
    await check("diagnostics overflow holds copy and restart", menu.length === 2 ? "" : JSON.stringify(menu));
    await shot("overflow-menu", "diagnostics");
    await key(ed, "Escape", { code: "Escape", vk: 27 });
    await sleep(300);
    const link = await inPage(`(() => { const a = document.querySelector('main .cc-section-line .cc-link'); if (!a) return null; a.scrollIntoView({ block: 'center' }); const r = a.getBoundingClientRect(); return { x: r.x + 8, y: r.y + r.height / 2 }; })()`);
    const frame = await webviewRect(ed);
    await ed.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: frame.x + link.x, y: frame.y + link.y });
    await sleep(300);
    const line = await inPage(`(() => { const a = document.querySelector('main .cc-section-line .cc-link'); return { button: getComputedStyle(a).textDecorationLine, text: getComputedStyle(a.querySelector('span')).textDecorationLine }; })()`);
    await check("hovering a link's icon underlines only its words", line.text === "underline" && line.button === "none" ? "" : JSON.stringify(line));
    await record({ surface: "behaviour", route: "diagnostics", tab: "main", state: "link-hover", webview: { width: 850, height: 700 }, source: "real VS Code + fixture" });
  } catch (e) { fail("behaviour diagnostics", e); }
  await clearWebviewSize(ed);
  save();
}

async function widthPass() {
  for (const [w, h] of [[639, 700], [640, 700], [860, 700], [1440, 800], [850, 668]]) {
    await setWebviewSize(ed, w, h);
    for (const route of ["overview", "subagent", "operations", "connections", "settings", "permissions", "runtimes"]) {
      const tag = `width ${w} ${route} ${ctx.theme} ${ctx.locale}`;
      if (ONLY && !ONLY.test(tag)) continue;
      try {
        // A narrow page has no menus: go there wide, then resize.
        await setWebviewSize(ed, 850, h);
        await goto(route);
        const tabs = await sectionTabs();
        if (tabs.length) await press(`[data-key="${tabs[0]}"]`);
        await setWebviewSize(ed, w, h);
        await capturePage({ surface: "widths", route, state: `w${w}x${h}`, source: "real VS Code, webview frame sized (emulated width)" });
        console.log("ok", tag);
      } catch (e) { fail(tag, e); }
      save();
    }
  }
  await clearWebviewSize(ed);
}

async function sidebarShots(state) {
  for (const w of [220, 280, 340, 420]) {
    await setSidebarWidth(ed, w);
    const p = await pageSession(ed, undefined, "!!document.querySelector('.sb')");
    let size = { width: w, height: 0 };
    if (p) { try { size = await p.eval("({ width: innerWidth, height: innerHeight })"); } finally { p.close(); } }
    await record({ surface: "sidebar", route: "sidebar", state: `${state}-${w}`, webview: size, source: "real VS Code + fixture" }, { view: false });
  }
  await setSidebarWidth(ed, 300);
}

/** One frame per design board, at its size and theme, for reference-versus-final pairs. */
async function comparePass() {
  const boards = [[1, "overview"], [2, "connections", "dark", "tunnel-authfailed"], [3, "subagent"], [4, "operations"], [5, "runtimes", "dark", "runtimes-downloading"], [7, "settings", "light"], [8, "permissions"], [9, "browser"], [10, "telegram"], [11, "diagnostics"], [12, "tools.activity"], [13, "plans"], [14, "authentication", "light"], [16, "about", "light"], [17, "whatsNew", "light"], [19, "overview", "dark", undefined, 640], [19, "subagent", "dark", undefined, 640], [20, "find", "dark"]];
  for (const [board, route, theme = "dark", state, width = 850] of boards) {
    const tag = `compare ${board} ${route} ${width}`;
    if (ONLY && !ONLY.test(tag)) continue;
    try {
      ctx = { theme, locale: ctx.locale };
      await setTheme(ed, theme);
      await setFixture(ed, state ? STATES[state].fixture : base);
      await setWebviewSize(ed, 850, 668);
      await goto(route === "find" ? "overview" : route);
      if (route === "plans") await press("main .cc-row-hit");
      const tabs = await sectionTabs();
      // Board 13 shows the ledger; every other board shows its page's first section.
      if (tabs.length) await press(`[data-key="${route === "plans" ? (tabs.find((t) => t.endsWith(":ledger")) ?? tabs[0]) : tabs[0]}"]`);
      if (route === "find") await press('[data-key="find:open"]');
      await setWebviewSize(ed, width, width === 850 ? 668 : 700);
      if (board === 19 && route === "subagent") await press("main .cc-row-hit");
      const p = await ccPage(ed);
      let i;
      try { await p.eval(`(() => { document.scrollingElement.scrollTop = 0; document.activeElement?.blur(); return 1; })()`); await settle(p); i = await info(p); } finally { p.close(); }
      await record({ surface: "comparisons", route: route === "find" ? "find" : route, board, state: state ?? "populated", webview: { width: i.width, height: i.height }, source: "real VS Code, webview frame sized to the board" });
      console.log("ok", tag);
    } catch (e) { fail(tag, e); }
    save();
  }
  await clearWebviewSize(ed);
  await setFixture(ed, base);
}

/** Actions that reach outside the isolated window (a browser, the network, the clipboard, an editor): never pressed. */
const EXTERNAL = /(^|\.)(done|copy|copyUrl|copyConnection|test|reconnect|enable|startQuick|switchIngress|open|openDiff|openGuide|openBotFather|refresh|discover|retry|reinstall|download|checkUpdate|install|activate|deactivate)$/i;

const OVERLAY_IN_PAGE = `[...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="popover-content"]')].some((e) => e.getBoundingClientRect().width > 0)`;
const OVERLAY_IN_WORKBENCH = `(() => { const d = document.querySelector('.monaco-dialog-box'); if (d) return 'native-dialog'; const q = document.querySelector('.quick-input-widget'); if (q && q.style.display !== 'none' && q.offsetParent !== null) return 'quick-pick'; return document.querySelector('.notifications-toasts .notification-toast') ? 'toast' : ''; })()`;

async function overlayKind() {
  if (await inPage(OVERLAY_IN_PAGE)) return "page";
  return evaluate(ed, OVERLAY_IN_WORKBENCH);
}

async function dismiss() {
  for (let i = 0; i < 4; i++) {
    if (!(await overlayKind())) return;
    await key(ed, "Escape", { code: "Escape", vk: 27 });
    await sleep(350);
  }
  await evaluate(ed, `(() => { document.querySelectorAll('.notification-toast .codicon-notifications-clear, .monaco-dialog-box .codicon-dialog-close').forEach((e) => e.click()); return 1; })()`);
  await sleep(300);
}

const skip = (entry) => { manifest.skipped.push({ ...entry, theme: ctx.theme, locale: ctx.locale }); };

const activeTab = () => evaluate(ed, `document.querySelector('.part.editor .tabs-container .tab.active .label-name')?.textContent?.trim() ?? ''`);

/** A press that opened an editor tab (a detail page, a document, a review) is captured there and the tab closed again. */
async function closeHandoff(meta) {
  let title = await activeTab();
  if (title === "CodeMCP" || title === "") return undefined;
  const opened = title;
  await record({ surface: "handoffs", route: meta.route, tab: meta.tab, state: "opened-tab", overlay: `tab-${slug(opened)}-${meta.stem}`, webview: { width: 0, height: 0 }, source: "real VS Code + fixture" }, { view: false });
  for (let i = 0; i < 4 && title !== "CodeMCP" && title !== ""; i++) {
    await key(ed, "w", { ctrl: true, code: "KeyW", vk: 87 });
    await sleep(600);
    await dismiss();
    title = await activeTab();
  }
  if (title !== "CodeMCP") { await runCommand(ed, "CodeMCP: Open Control Center"); await sleep(1200); }
  return opened;
}

/** Every control of the page is pressed once per distinct action; whatever opens is captured and closed, the rest is logged. */
async function pressEverything(route, tab) {
  const seen = new Set();
  const mark = () => inPage(`[...document.querySelectorAll('main button:not([role="tab"]), main summary, main [role="combobox"]:not(button)')].filter((e) => e.getBoundingClientRect().width > 0 && !e.closest('.cc-settings-nav')).map((e, i) => { e.setAttribute('data-qa', 'c' + i); const key = e.getAttribute('data-key') ?? ''; const row = e.classList.contains('cc-row-hit'); return { sel: '[data-qa="c' + i + '"]', key, row, action: key.startsWith('pick:') ? 'picker' : key.split(':')[0], label: (e.getAttribute('aria-label') || e.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 40), status: e.closest('.cc-row')?.querySelector('.cc-status')?.textContent?.trim() ?? '', disabled: e.getAttribute('aria-disabled') === 'true' || e.disabled, disclosure: e.hasAttribute('aria-expanded') && !e.hasAttribute('aria-haspopup') && e.getAttribute('role') !== 'combobox' }; })`);
  const list = await mark();
  /** A press may switch the section or close the open item: put the page back before looking for the next control. */
  const restore = async () => {
    await goto(route);
    if (route === "plans") await press("main .cc-row-hit");
    if (tab !== "main") await press(`main [data-key$=":${tab}"][role="tab"], .cc-settings-nav [data-key="settings:${tab}"]`);
  };
  const locate = async (c) => {
    const same = (x) => x.key === c.key && x.label === c.label;
    let found = (await mark()).find(same);
    if (!found) { await restore(); found = (await mark()).find(same); }
    return found;
  };
  for (const [n, c] of list.entries()) {
    const at = { route, tab, control: c.label || c.key || `control ${n}` };
    // Rows of one kind (the same action and state) open the same view; one of them stands for the group.
    const identity = c.row ? `row|${c.action}|${c.status}` : c.disclosure ? `disc|${c.label}` : c.action && c.action !== "picker" ? `${c.action}|${c.label}` : `${c.key}|${c.label}`;
    if (seen.has(identity)) { skip({ ...at, reason: "same control as an earlier one on this page" }); continue; }
    seen.add(identity);
    if (c.disabled) { skip({ ...at, reason: "disabled by the host (shown with its reason in the page capture)" }); continue; }
    if (c.action === "go") continue;
    if (EXTERNAL.test(c.action)) { skip({ ...at, reason: `not pressed: ${c.action} reaches outside the isolated window` }); continue; }
    const stem = `${tab}-${slug(c.label || c.key)}-${n}`;
    try {
      // The page redraws after presses: the control is found again, not remembered by position.
      const now = await locate(c);
      if (!now || !(await press(now.sel, { wait: 800 }))) { skip({ ...at, reason: "the control only exists in a state an earlier press left" }); continue; }
      const sel = now.sel;
      const opened = await closeHandoff({ route, tab, stem });
      if (opened) { skip({ ...at, reason: `opens the editor tab “${opened}” (captured in handoffs/)` }); continue; }
      const kind = await overlayKind();
      const i = await inPage(`(() => ({ cls: document.querySelector('main').className, width: innerWidth, height: innerHeight, expanded: document.querySelector('${sel}')?.getAttribute('aria-expanded') === 'true' }))()`);
      const meta = { surface: "overlays", route, tab, webview: { width: i.width, height: i.height }, source: "real VS Code + fixture" };
      if (kind) {
        await record({ ...meta, state: "populated", overlay: `${kind}-${stem}` });
        await dismiss();
      } else if (!i.cls.includes(`page-${route.replace(/\./g, "-")}`)) {
        skip({ ...at, reason: "navigates to another page, captured there" });
        await restore();
      } else if (c.disclosure && i.expanded) {
        await capturePage({ ...meta, state: "expanded", overlay: `expanded-${stem}` });
        await press(sel, { wait: 300 });
      } else if (c.row) {
        await capturePage({ ...meta, state: `selected-${slug(c.status || c.action)}`, overlay: `detail-${stem}` });
      } else {
        // The press changed the page in place (a section, a filter, a preview): that state is evidence too.
        await capturePage({ ...meta, state: `after-${slug(c.label || c.key)}`, overlay: `after-${stem}` });
        await restore();
      }
    } catch (e) { fail(`control ${route}/${tab} ${c.label}`, e); await dismiss().catch(() => undefined); }
  }
}

/** Invalid input and unsaved changes of every editable form, then discarded: nothing is saved. */
async function formStates(route, tab) {
  const fields = await inPage(`[...document.querySelectorAll('main .cc-field-row input:not([type="checkbox"]):not([disabled])')].map((e, i) => { e.setAttribute('data-qa', 'f' + i); return { sel: '[data-qa="f' + i + '"]', type: e.type, number: e.inputMode === 'numeric' || e.type === 'number' }; })`);
  const picked = [fields.find((f) => f.number), fields.find((f) => !f.number)].filter(Boolean);
  if (!picked.length) return;
  for (const [n, f] of picked.entries()) {
    await press(f.sel, { wait: 200 });
    await inPage(`(() => { document.querySelector('${f.sel}')?.select(); return 1; })()`);
    await ed.cdp.send("Input.insertText", { text: f.number ? "999999999" : " not a valid value " });
    await key(ed, "Tab", { code: "Tab", vk: 9 });
    await sleep(700);
    await capturePage({ surface: "forms", route, tab, state: f.number ? "invalid-number" : "unsaved-text", overlay: `form-${n}`, source: "real VS Code + fixture" });
  }
  await inPage(`(() => { [...document.querySelectorAll('main .cc-form-actions button')].find((b) => /cancel|discard|reset|hủy|bỏ/i.test(b.textContent))?.click(); return 1; })()`);
  await sleep(500);
}

/** Pointer hover and keyboard focus on the page's first row, first action and header. */
async function hoverAndFocus(route) {
  const i = await inPage(`({ width: innerWidth, height: innerHeight })`);
  const meta = { surface: "interaction", route, webview: { width: i.width, height: i.height }, source: "real VS Code + fixture" };
  for (const [name, selector] of [["row", "main .cc-row[data-go]"], ["button", "main [data-slot='button']:not(.cc-link)"], ["menu-tab", "header [data-key^='group:']"]]) {
    const r = await inPage(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({ block: 'center' }); const b = e.getBoundingClientRect(); return { x: b.x + Math.min(b.width / 2, 40), y: b.y + b.height / 2 }; })()`);
    if (!r) { skip({ route, tab: "main", control: `hover ${name}`, reason: "the page has none" }); continue; }
    const frame = await webviewRect(ed);
    await ed.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: frame.x + r.x, y: frame.y + r.y });
    await sleep(400);
    await record({ ...meta, state: `hover-${name}`, overlay: `hover-${name}` });
  }
  await inPage(`(() => { document.scrollingElement.scrollTop = 0; const h = document.querySelector('#page-title'); h?.setAttribute('tabindex', '-1'); h?.focus(); return 1; })()`);
  for (let n = 1; n <= 3; n++) {
    await key(ed, "Tab", { code: "Tab", vk: 9 });
    await sleep(300);
    await record({ ...meta, state: `focus-${n}`, overlay: `focus-${n}` });
  }
}

/** The sidebar's own menus, opened like a user. */
async function sidebarMenus() {
  const p = await pageSession(ed, undefined, "!!document.querySelector('.sb')");
  if (!p) throw new Error("no sidebar view");
  try {
    const count = await p.eval(`[...document.querySelectorAll('[aria-haspopup="menu"]')].map((e, i) => e.setAttribute('data-qa', 'm' + i)).length`);
    for (let i = 0; i < count; i++) {
      await openTrigger(p, `[data-qa="m${i}"]`);
      await sleep(500);
      await record({ surface: "sidebar", route: "sidebar", state: "menu", overlay: `menu-${i}`, webview: { width: 300, height: 0 }, source: "real VS Code + fixture" }, { view: false });
      await p.eval(`(() => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return 1; })()`);
      await sleep(300);
    }
    if (!count) skip({ route: "sidebar", tab: "main", control: "menus", reason: "no menu trigger in this state" });
  } finally { p.close(); }
}

const UNANSWERED = Object.fromEntries(["info", "subagent", "subagentRuns", "subagentRun", "trace", "browserHub", "work", "changes", "capabilities", "skills", "memory", "operations", "policy", "gatewayApprovals", "oauth", "oauthGrants", "oauthClients", "endpoints", "telegram", "telegramPending", "telegramAccounts", "telegramFeatures", "telegramNotifications", "telegramActivity", "runtimes", "plans", "planDetail", "planSessions", "logs"].map((k) => [k, "__unanswered__"]));

async function interactionPass() {
  const clean = async () => { await dismiss().catch(() => undefined); await closeHandoff({ route: "overview", tab: "main", stem: "leftover" }); await setFixture(ed, base); };
  for (const route of ROUTES) {
    const tag = `interactions ${route} ${ctx.theme} ${ctx.locale}`;
    if (ONLY && !ONLY.test(tag)) continue;
    try {
      await clean();
      await goto(route);
      if (route === "plans") await press("main .cc-row-hit");
      await hoverAndFocus(route);
      const tabs = await sectionTabs();
      for (const t of tabs.length ? tabs : [undefined]) {
        if (t) await press(`[data-key="${t}"]`);
        const tab = t ? t.split(":").pop() : "main";
        await formStates(route, tab);
        await pressEverything(route, tab);
        await dismiss();
      }
      if (route === "settings") {
        const groups = await inPage(`[...document.querySelectorAll('.cc-settings-nav [data-key^="settings:"]')].map((e) => e.dataset.key)`);
        for (const g of groups) {
          await press(`[data-key="${g}"]`);
          await capturePage({ surface: "system", route, tab: g.split(":")[1], state: "settings-group", source: "real VS Code + fixture" });
          await formStates(route, g.split(":")[1]);
          await pressEverything(route, g.split(":")[1]).catch((e) => fail(`settings ${g}`, e));
        }
      }
      console.log("ok", tag);
    } catch (e) { fail(tag, e); }
    save();
  }
  try {
    await setFixture(ed, UNANSWERED);
    await routePass("unanswered", ROUTES);
    await clean();
    await sidebarMenus();
  } catch (e) { fail(`interactions extra ${ctx.theme} ${ctx.locale}`, e); }
  await setFixture(ed, base);
  save();
}

async function placeWindow() {
  execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "integration-tests/visual/window.ps1"), "-Title", "demo-project", "-X", String(workX), "-Y", String(workY), "-Width", String(OUTER.width), "-Height", String(OUTER.height)]);
  await sleep(1200);
}

for (const locale of LOCALES) {
  ctx = { theme: "dark", locale };
  ed = await launch({ vscodeExe: vscodeExePath(VERSION), extensionDevelopmentPath: join(root, "extensions/codemcp"), theme: "dark", settings: { "codemcp.language": locale } });
  try {
    await sleep(5000);
    await placeWindow();
    await openActivity(ed, "CodeMCP");
    await setSidebarWidth(ed, 300);
    await runCommand(ed, "CodeMCP: Activate Here");
    await sleep(2500);
    await runCommand(ed, "CodeMCP: Open Control Center");
    await sleep(2500);
    await setFixture(ed, base);
    for (const theme of THEMES) {
      ctx = { theme, locale };
      await setTheme(ed, theme);
      if (PASSES.includes("routes")) await routePass("populated");
      if (PASSES.includes("interactions")) await interactionPass();
      if (PASSES.includes("dr2")) await reviewPass();
      if (PASSES.includes("behaviour")) await behaviourPass();
      if (PASSES.includes("narrow")) await narrowPass(arg("--widths", "639,640,859,860").split(",").map(Number));
      if (PASSES.includes("overlays")) await overlayPass();
      if (PASSES.includes("states")) {
        for (const [name, s] of Object.entries(STATES)) {
          await setFixture(ed, s.fixture);
          await routePass(name, s.routes);
        }
        await setFixture(ed, base);
      }
      if (PASSES.includes("sidebar")) {
        await sidebarShots("populated");
        await setFixture(ed, STATES.empty.fixture);
        await sidebarShots("empty");
        await setFixture(ed, STATES["gateway-down"].fixture);
        await sidebarShots("gateway-down");
        await setFixture(ed, base);
      }
    }
    if (PASSES.includes("compare") && locale === "en") { ctx = { theme: "dark", locale }; await comparePass(); await setTheme(ed, "dark"); }
    if (PASSES.includes("widths")) { ctx = { theme: "dark", locale }; await setTheme(ed, "dark"); await widthPass(); }
    if (PASSES.includes("hc")) {
      for (const theme of ["hc", "hcLight"]) {
        ctx = { theme, locale };
        await setTheme(ed, theme);
        await routePass("populated", ["overview", "subagent", "operations", "connections", "permissions", "settings", "runtimes", "browser"]);
        await sidebarShots("populated");
      }
    }
  } finally { await close(ed); save(); }
}
const failures = manifest.failures.length - earlier.failures;
const geometryProblems = manifest.geometry.length - earlier.geometry;
const behaviourFailed = manifest.behaviour.slice(earlier.behaviour).filter((b) => !b.ok).length;
console.log(`${manifest.captures.length} images, ${failures} failures, ${geometryProblems} layout problems, ${behaviourFailed} failed behaviour checks, ${dirname(manifestPath)}`);
if (failures || geometryProblems || behaviourFailed) process.exitCode = 1;
