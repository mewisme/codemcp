// Full-page pictures of every Control Center destination, tab and state, plus the decision pages, from a REAL VS Code window with
// the real extension. "Full page" = the webview frame is sized to the page's whole scroll height, then the frame is captured.
// usage: node integration-tests/visual/capture-shadcn.mjs [--out .local/capture-shadcn] [--version 1.149.1] [--only <prefix>] [--widths 1440,640,375,260]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fx, NOW, rich, richKernels, richPending, bigTraceSelected } from "./fixtures.mjs";
import { freePort, oauthClient, oauthSeed } from "./oauth-client.mjs";
import { close, launch, mcp, navTo, openActivity, pageSession, resize, root, runCommand, screenshot, setFixture, setTheme, setWebviewSize, clearWebviewSize, sleep, vscodeExePath, waitFor, webviewRect, ccPage } from "./harness.mjs";

const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const OUT = arg("--out", ".local/capture-shadcn");
const VERSION = arg("--version", "1.149.1");
const ONLY = arg("--only", "");
const WIDTHS = arg("--widths", "1440,640,375,260").split(",").map(Number);
mkdirSync(OUT, { recursive: true });
const log = [];
const note = (s) => { log.push(s); process.stdout.write(`${s}\n`); };
const slug = (s) => s.replace(/[^A-Za-z0-9._-]+/g, "-");
const want = (g) => ONLY === "" || g.startsWith(ONLY);
const WIN_W = 1800;

const bunReady = { id: "bun", state: "ready", channel: "latest", target: "windows-x64", active: { tag: "bun-v1.4.5", version: "1.4.5", size: 98_000_000, installedAt: NOW - 7_200_000 }, previous: { tag: "bun-v1.4.4", version: "1.4.4", size: 97_000_000, installedAt: NOW - 864_000_000 }, installedCount: 2, provenance: { level: "github-digest", signed: false, source: "github.com/oven-sh/bun", tag: "bun-v1.4.5", assetName: "bun-windows-x64.zip", archiveSha256: "ab".repeat(32), stale: false }, lastCheckedAt: NOW - 600_000, can: { retry: "alreadyReady", reinstall: null, rollback: null, cleanup: null } };
const rtBase = { platform: "win32-x64", remote: null, trusted: true, activation: true, settings: { autoDownload: true, updateCheckIntervalHours: 24, maxCacheSizeMB: 600, bun: { enabled: true, channel: "latest", tag: "" }, python: { enabled: true, customInterpreter: false }, problems: [] }, assets: [bunReady], runtimes: [{ runtime: "python", state: "ready", version: "3.12.4", source: "project", venv: true }, { runtime: "bun", state: "ready", version: "1.4.5" }], kernels: [{ kernelId: "ek-0123456789abcdef", runtime: "python", state: "running", persistent: true, ageMs: 540_000, idleMs: 0, cellRunning: true, queued: 1 }, { kernelId: "ek-fedcba9876543210", runtime: "bun", state: "ready", persistent: true, ageMs: 3_600_000, idleMs: 120_000, cellRunning: false, queued: 0 }], pending: [], grammars: { release: "r1", total: 42, linked: 12, installed: 3, notInstalled: 27, invalid: 0, downloadsAllowed: true } };

const NEED = `(() => { const vh = innerHeight; let need = Math.max(vh, document.documentElement.scrollHeight);
  for (const e of document.querySelectorAll("*")) { const s = getComputedStyle(e); if ((s.overflowY === "auto" || s.overflowY === "scroll") && e.scrollHeight > e.clientHeight + 1 && e.clientHeight >= vh * 0.4) need = Math.max(need, vh + e.scrollHeight - e.clientHeight); }
  return Math.ceil(need); })()`;

/** Sizes the frame to the whole page and saves it. `get` returns a session on the frame to measure. */
async function full(ed, get, dir, name, w) {
  if (!want(dir)) return;
  let h = 900;
  for (let pass = 0; pass < 3; pass++) {
    await resize(ed, WIN_W, Math.min(h + 260, 7000));
    await setWebviewSize(ed, w, h);
    await sleep(500);
    const p = await get();
    const need = Math.min(await p.eval(NEED), 6500);
    p.close();
    if (Math.abs(need - h) <= 2) break;
    h = Math.max(need, 300);
  }
  await sleep(300);
  const rect = await webviewRect(ed);
  mkdirSync(join(OUT, dir), { recursive: true });
  await screenshot(ed, join(OUT, dir, `${slug(name)}-${w}x${h}.png`), rect ? { x: rect.x, y: rect.y, width: Math.max(1, rect.width), height: Math.max(1, rect.height) } : undefined);
  note(`shot ${dir}/${name}-${w}x${h}`);
}

const cc = (ed) => () => ccPage(ed);
const port = await freePort();
const ORIGIN = `http://127.0.0.1:${port}`;
const oauth = oauthClient(ORIGIN);

/** Every navigation entry and, on the tools page, every tab (discovered from the page, not hard-coded). */
async function discover(ed) {
  await setWebviewSize(ed, 1440, 900);
  await sleep(500);
  const p = await ccPage(ed);
  const routes = await p.eval(`[...document.querySelectorAll('nav [data-key^="nav:"]')].map((e) => e.dataset.key.slice(4))`);
  p.close();
  const tabs = [];
  for (const r of routes) {
    await navTo(ed, r, 900);
    const q = await ccPage(ed);
    const t = await q.eval(`[...document.querySelectorAll('[data-key]')].map((e) => e.dataset.key).filter((k) => /^tab:/.test(k) || /^ui\\.(telegram|connections|auth)\\.tab:[a-z]+$/.test(k))`);
    q.close();
    if (t.length) tabs.push({ route: r, tabs: t });
  }
  return { routes, tabs };
}

async function openTab(ed, key) {
  // Radix tabs and toggle items react to a real press, not to element.click()
  if (!(await realClick(ed, `[data-key="${key}"]`))) note(`WARN no tab ${key}`);
  await sleep(1000);
}

const tabName = (k) => k.replace(/^ui\.(\w+)\.tab:/, "$1-").replace(":", "-");

/** Opens every collapsed disclosure of the page (a closed one hides its table). */
async function openAll(ed) {
  const p = await ccPage(ed);
  const n = await p.eval(`(() => { const l = [...document.querySelectorAll('main button[aria-expanded="false"][data-state="closed"]')].filter((b) => b.parentElement?.matches("[data-state]") && b.nextElementSibling?.matches("[data-state]")); l.forEach((b) => b.click()); return l.length; })()`);
  p.close();
  if (n > 0) await sleep(700);
}

// Pages that must show a grid, a table or a list with rows once the rich fixture is loaded. Others (forms, facts, About) are exempt.
const ROWS_ROUTES = new Set(["operations", "permissions", "agents", "managed", "providers", "connections", "diagnostics", "runtimes", "tools.activity", "tools.reviews", "tools.changes", "tools.capabilities", "tools.skills", "tools.memory"]);
const ROWS_TABS = new Set(["telegram-accounts", "telegram-features", "telegram-notifications", "telegram-activity", "telegram-pairing", "auth-clients", "tab-tools.reviews", "tab-tools.changes", "tab-tools.capabilities", "tab-tools.skills", "tab-tools.memory", "tab-tools.activity"]);
async function checkRows(ed, dir, label, expected) {
  if (!want(dir)) return;
  const p = await ccPage(ed);
  const n = await p.eval(`document.querySelectorAll("main tbody tr, main li[data-id]").length`);
  p.close();
  note(`rows ${label} = ${n}`);
  if (expected && n === 0) note(`WARN NOROWS ${label}`);
}

async function pass(ed, dir, routes, tabs, widths) {
  for (const r of routes) {
    const own = tabs.find((t) => t.route === r);
    const filters = own?.tabs.filter((k) => !k.startsWith("tab:")) ?? [];
    await setWebviewSize(ed, 1440, 900);
    await navTo(ed, r, 1100);
    // the host remembers the last section of a page: start every page on its first one
    if (filters.length) await openTab(ed, filters[0]);
    await openAll(ed);
    await checkRows(ed, dir, `${r}`, ROWS_ROUTES.has(r));
    for (const w of widths) await full(ed, cc(ed), dir, `route-${r}`, w);
    if (own) for (const k of own.tabs) {
      if (filters.length && k === filters[0]) continue;
      await setWebviewSize(ed, 1440, 900);
      await navTo(ed, r, 900);
      await openTab(ed, k);
      await openAll(ed);
      await checkRows(ed, dir, `${r} ${tabName(k)}`, ROWS_TABS.has(tabName(k)));
      for (const w of widths) await full(ed, cc(ed), dir, `route-${r}-${tabName(k)}`, w);
    }
  }
}

async function session(lang, body) {
  const ed = await launch({ vscodeExe: vscodeExePath(VERSION), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: WIN_W, height: 1000, theme: "dark", settings: { "codemcp.language": lang, "diffEditor.renderSideBySide": true }, seed: oauthSeed(ORIGIN, port) });
  try {
    await sleep(6000);
    await openActivity(ed, "CodeMCP");
    await runCommand(ed, "CodeMCP: Activate Here");
    await waitFor(ed, `/Active in this window|Đang hoạt động trong cửa sổ này/.test(document.querySelector(".part.sidebar")?.innerText ?? "")`, 25000, "activation");
    await runCommand(ed, "CodeMCP: Open Control Center");
    await sleep(1500);
    await body(ed);
  } finally {
    await clearWebviewSize(ed).catch(() => undefined);
    await close(ed);
  }
}

const base = { ...rich, runtimes: { ...rtBase, kernels: richKernels, pending: richPending } };

/**
 * A real mouse click on the first element of the Control Center frame that matches `selector` (and whose text matches `re`):
 * scrolled into view, moved to, pressed and released at its centre. False when no such element exists.
 */
async function realClick(ed, selector, re) {
  const p = await ccPage(ed);
  try {
    const at = await p.eval(`(() => { const re = ${re ? `new RegExp(${JSON.stringify(re.source)}, ${JSON.stringify(re.flags)})` : "null"}; const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => !re || re.test(x.textContent.trim().replace(/\\s+/g, " "))); if (!e) return null; e.scrollIntoView({ block: "center", inline: "nearest" }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    if (!at) return false;
    await sleep(150);
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await p.cdp.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 });
    return true;
  } finally { p.close(); }
}

/** Escape inside the Control Center frame (closes a menu or popover). */
async function keyEscape(ed) {
  const p = await ccPage(ed);
  try {
    const base = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 };
    await p.cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
    await p.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  } finally { p.close(); }
}

/** The frame as the person sees it (no resizing to the page height): for popups that are open. */
async function view(ed, dir, name, w, h) {
  if (!want(dir)) return;
  await resize(ed, WIN_W, h + 260);
  await setWebviewSize(ed, w, h);
  await sleep(500);
  const rect = await webviewRect(ed);
  mkdirSync(join(OUT, dir), { recursive: true });
  await screenshot(ed, join(OUT, dir, `${slug(name)}-${w}x${h}.png`), rect ? { x: rect.x, y: rect.y, width: Math.max(1, rect.width), height: Math.max(1, rect.height) } : undefined);
  note(`shot ${dir}/${name}-${w}x${h}`);
}

async function controlCenter(ed, lang) {
  await setFixture(ed, base);
  await setWebviewSize(ed, 1440, 900);
  const { routes, tabs } = await discover(ed);
  note(`routes: ${routes.join(", ")}; tabs: ${JSON.stringify(tabs)}`);
  if (lang === "vi") {
    await pass(ed, "vi-dark", routes, tabs, [1440, 375]);
    return;
  }
  // every route and tab, dark, English, at every width
  await pass(ed, "en-dark", routes, tabs, WIDTHS);
  for (const theme of ["light", "hc", "hcLight"]) {
    await setTheme(ed, theme);
    await pass(ed, `en-${theme}`, routes, tabs, [1440, 375]);
  }
  await setTheme(ed, "dark");

  // states of the host's snapshot
  const states = {
    "gateway-down": { snapshot: { link: { state: "failed", reason: "the gateway process exited (code 3)" } }, providers: null, agents: null, agentsError: "this window is not attached to the gateway yet", browser: null, info: null },
    "workspace-blocked-browser-unsupported": { snapshot: { coordination: { state: "blocked", role: "nobody", holderLabel: null, generation: 3, blockedReason: "unfinishedWrite", youId: "x", windows: [] } }, agents: [], providers: fx.providers, browser: { backend: "integrated", externalEnabled: false, adapters: [{ adapter: "integrated", state: "unsupported", reason: "this editor has no browser debugger" }, { adapter: "external", state: "disabled" }], sessions: [] } },
    "connections-authfailed": { ...fx, snapshot: { openai: { enabled: true, tunnelId: "tun_demo", hasCredential: true, state: "authFailed", rejectedStatus: 401 }, cloudflare: { namedEnabled: false, hasNamedToken: true, named: { configured: false }, quick: { configured: true, state: "running", url: "https://random-words.trycloudflare.com" } } } },
    "no-data": { agents: [], browser: null, providers: [], memory: [] },
    "runtimes-provisioning": { ...fx, runtimes: { ...rtBase, kernels: [], assets: [{ ...bunReady, state: "downloading", active: undefined, previous: undefined, provenance: undefined, installedCount: 0, progress: { phase: "downloading", receivedBytes: 31_000_000, totalBytes: 98_000_000, bytesPerSecond: 4_200_000 }, can: { retry: "busy", reinstall: "busy", rollback: "busy", cleanup: "busy" } }], runtimes: [rtBase.runtimes[0], { runtime: "bun", state: "provisioning", reason: "the JavaScript runtime is being installed" }], pending: [{ id: "bun", summary: "Installing bun", state: "running", startedAt: NOW - 8000 }] } },
    "runtimes-offline": { ...fx, runtimes: { ...rtBase, kernels: [], assets: [{ ...bunReady, state: "failed", offline: true, active: undefined, previous: undefined, provenance: undefined, installedCount: 0, error: { code: "network", message: "GitHub could not be reached" }, can: { retry: null, reinstall: null, rollback: "noPrevious", cleanup: null } }], runtimes: [{ runtime: "python", state: "unavailable", reason: "no Python 3.9 or newer was found", retryable: true }, { runtime: "bun", state: "unavailable", reason: "the JavaScript runtime is not installed and could not be downloaded (offline?)", retryable: true }] } },
    "runtimes-no-host": { ...fx, runtimes: null, runtimesError: null },
  };
  const homeOf = { "runtimes-provisioning": "runtimes", "runtimes-offline": "runtimes", "runtimes-no-host": "runtimes", "connections-authfailed": "connections", "workspace-blocked-browser-unsupported": "browser" };
  for (const [name, patch] of Object.entries(states)) {
    await setFixture(ed, patch);
    for (const r of [...new Set([homeOf[name] ?? "overview", "overview"])].filter((x) => routes.includes(x))) {
      await setWebviewSize(ed, 1440, 900);
      await navTo(ed, r, 1100);
      for (const w of [1440, 375]) await full(ed, cc(ed), `state-${name}`, `route-${r}`, w);
    }
  }

  // table features on the biggest grid (the tool-call history): sorting, a faceted filter, page 2, the column menu, a chosen call, the card layout
  await setFixture(ed, base);
  const act = routes.find((r) => /tools|activity/.test(r)) ?? "tools";
  const fresh = async () => { await setWebviewSize(ed, 1440, 900); await navTo(ed, routes.find((r) => r !== act) ?? "overview", 500); await navTo(ed, act, 1200); };
  const dir = "state-activity-table";
  await fresh();
  if (await realClick(ed, 'th button[title="Tool"]')) {
    await sleep(500);
    if (await realClick(ed, '[role="menuitemcheckbox"]', /^Ascending/)) {
      await sleep(600);
      await view(ed, dir, "sorted-tool-ascending", 1440, 900);
      await full(ed, cc(ed), dir, "sorted-tool-ascending-full", 1440);
    } else note("no Ascending item");
  } else note("no sortable Tool column header");

  await fresh();
  if (await realClick(ed, '[data-slot="grid-toolbar"] button', /^Status/)) {
    await sleep(500);
    await view(ed, dir, "filter-status-menu-open", 1440, 900);
    for (const label of ["Failed", "Refused"]) if (!(await realClick(ed, '[role="option"]', new RegExp(`^${label}`)))) note(`no filter option ${label}`);
    await sleep(500);
    await view(ed, dir, "filter-status-failed-refused-menu-open", 1440, 900);
    await keyEscape(ed);
    await sleep(400);
    await full(ed, cc(ed), dir, "filter-status-failed-refused", 1440);
  } else note("no Status filter chip");

  await fresh();
  if (await realClick(ed, 'button[aria-label="Go to next page"]')) {
    await sleep(500);
    await full(ed, cc(ed), dir, "page-2", 1440);
  } else note("no next-page button");

  await fresh();
  if (await realClick(ed, 'button[aria-label="Choose columns"]')) {
    await sleep(500);
    await realClick(ed, '[role="option"]', /^Data/);
    await sleep(400);
    await view(ed, dir, "column-menu-open-data-hidden", 1440, 900);
    await keyEscape(ed);
    await sleep(400);
    await full(ed, cc(ed), dir, "column-hidden-data", 1440);
  } else note("no column menu button");

  await fresh();
  {
    const p = await ccPage(ed);
    const ok = await p.eval(`(() => { const i = document.querySelector('main input[type=search]'); if (!i) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; set.call(i, "run_command"); i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    p.close();
    await sleep(900);
    if (ok) await full(ed, cc(ed), dir, "search-run_command", 1440); else note("no search box");
  }

  await fresh();
  {
    const p = await ccPage(ed);
    const ok = await p.eval(`(() => { const i = document.querySelector('main input[type=search]'); if (!i) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; set.call(i, "zzz-no-such-call"); i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    p.close();
    await sleep(900);
    if (ok) for (const w of [1440, 375]) await full(ed, cc(ed), "state-activity-no-match", "filter", w); else note("no filter input");
  }

  // a chosen call: the list and its details side by side, then the stored output
  for (const tab of ["input", "output", "overview"]) {
    await setFixture(ed, { ...base, trace: { ...bigTraceSelected, tab } });
    await setWebviewSize(ed, 1440, 900);
    await navTo(ed, act, 1200);
    for (const w of [1440, 800, 375]) await full(ed, cc(ed), "state-activity-call-selected", `call-${tab}`, w);
  }

  // the card layout of the same table, and its Filters panel opened with a real click
  await setFixture(ed, base);
  await fresh();
  await setWebviewSize(ed, 375, 900);
  await sleep(700);
  await full(ed, cc(ed), dir, "narrow-cards", 375);
  await setWebviewSize(ed, 375, 900);
  if (await realClick(ed, '[data-slot="grid-toolbar"] button', /^Filters/)) {
    await sleep(600);
    await view(ed, dir, "narrow-filters-open", 375, 900);
  } else note("no Filters button at 375");
}

const decisionWhere = `!!document.querySelector("[data-choice]")`;
const deny = async (ed) => { const p = await pageSession(ed, undefined, decisionWhere); if (!p) return; await p.eval(`setTimeout(() => document.querySelector('[data-choice="deny"]').click(), 30), true`, 5000).catch(() => undefined); p.close(); await sleep(900); };
async function decisionShots(ed, dir, name, open, widths) {
  const pending = open();
  void Promise.resolve(pending).catch(() => undefined);
  for (let i = 0; i < 80; i++) { const p = await pageSession(ed, undefined, decisionWhere); if (p) { p.close(); break; } await sleep(300); }
  const get = async () => { for (let i = 0; i < 40; i++) { const p = await pageSession(ed, undefined, decisionWhere); if (p) return p; await sleep(250); } throw new Error("no decision page"); };
  for (const w of widths) await full(ed, get, dir, name, w);
  await deny(ed);
  await clearWebviewSize(ed).catch(() => undefined);
  await resize(ed, WIN_W, 1000);
}
async function decisions(ed, lang) {
  const long = `echo ${"approval-text-".repeat(40)}`;
  const write = { path: "sample.py", content: Array.from({ length: 40 }, (_, i) => `def f${i}():\n    return "line ${i}"\n`).join("\n") };
  const sets = lang === "en" ? [["dark", [1440, 640, 375, 260]], ["light", [1440, 375]], ["hc", [1440, 375]]] : [["dark", [1440, 375]]];
  for (const [theme, widths] of sets) {
    await setTheme(ed, theme);
    const d = `decision-${lang}-${theme}`;
    await decisionShots(ed, d, "approval-command", () => mcp(ed, "run_command", { command: long }), widths);
    await decisionShots(ed, d, "approval-write", () => mcp(ed, "write_file", write), widths);
    await decisionShots(ed, d, "consent", async () => {
      const end = Date.now() + 40000;
      for (;;) { try { await oauth.discover(); break; } catch { if (Date.now() > end) throw new Error("the OAuth origin never came up"); await sleep(500); } }
      return oauth.authorize("A connector with a rather long display name that has to wrap inside a narrow panel", "read write");
    }, widths);
  }
  await setTheme(ed, "dark");
}

try {
  for (const lang of ["en", "vi"]) {
    await session(lang, async (ed) => {
      await controlCenter(ed, lang);
      await decisions(ed, lang);
    });
  }
} finally {
  writeFileSync(join(OUT, "capture-log.txt"), `${log.join("\n")}\n`);
}
