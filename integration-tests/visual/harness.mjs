/* global fetch */
// Drives a REAL desktop VS Code window over the Chromium DevTools protocol (the editor's own --remote-debugging-port):
// launches it with a throw-away profile and the extension, sets window size, theme and sidebar width, runs commands and takes
// screenshots of what the editor actually renders. Nothing here is a mock: the pictures are the workbench, the Activity Bar views
// and the Control Center webview as a user sees them.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const root = resolve(here, "../..");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const THEMES = { dark: "Default Dark Modern", light: "Default Light Modern", hc: "Default High Contrast", hcLight: "Default High Contrast Light" };

/** Minimal CDP session over a WebSocket. */
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.n = 0;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.method) for (const fn of this.handlers.get(m.method) ?? []) fn(m.params);
      if (m.id && this.pending.has(m.id)) {
        const { ok, fail } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) fail(new Error(`${m.error.message}`)); else ok(m.result);
      }
    });
  }
  static async open(url) {
    const ws = new WebSocket(url);
    await new Promise((ok, fail) => { ws.addEventListener("open", ok, { once: true }); ws.addEventListener("error", () => fail(new Error(`cannot connect to ${url}`)), { once: true }); });
    return new Cdp(ws);
  }
  /** Subscribes to a DevTools event (e.g. "Log.entryAdded"); returns the unsubscribe function. */
  on(method, fn) {
    const set = this.handlers.get(method) ?? new Set();
    set.add(fn);
    this.handlers.set(method, set);
    return () => set.delete(fn);
  }
  send(method, params = {}, ms = 30000) {
    const id = ++this.n;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((ok, fail) => { this.pending.set(id, { ok, fail }); setTimeout(() => { if (this.pending.delete(id)) fail(new Error(`${method} timed out`)); }, ms); });
  }
  close() { try { this.ws.close(); } catch { /* closed */ } }
}

/**
 * Starts the editor. `vscodeExe`: the Code.exe of a @vscode/test-electron download; `extensionDevelopmentPath` or `vsix`
 * (installed into the profile) selects what is under test.
 */
export async function launch(o) {
  const ed = { work: mkdtempSync(join(tmpdir(), "codemcp-vis-")), closed: false };
  // Whatever fails on the way, no window and no folder stays behind.
  try { await start(ed, o); } catch (error) { await close(ed); throw error; }
  return ed;
}

async function start(ed, o) {
  const { work } = ed;
  // Several isolated windows may run at once: the debugging port is one the system says is free, never a guess.
  const port = o.port ?? (await (await import("./oauth-client.mjs")).freePort());
  const user = join(work, "user");
  const ext = join(work, "ext");
  mkdirSync(join(user, "User"), { recursive: true });
  const folder = o.folder ?? join(work, "demo-project");
  if (!o.folder) cpSync(join(root, "integration-tests/fixtures/workspace"), folder, { recursive: true });
  const settings = {
    "workbench.colorTheme": THEMES[o.theme ?? "dark"],
    "workbench.startupEditor": "none",
    "workbench.tips.enabled": false,
    "workbench.welcomePage.walkthroughs.openOnInstall": false,
    "workbench.secondarySideBar.defaultVisibility": "hidden",
    "chat.disableAIFeatures": true,
    "chat.commandCenter.enabled": false,
    "security.workspace.trust.enabled": false,
    "telemetry.telemetryLevel": "off",
    "update.mode": "none",
    "extensions.autoUpdate": false,
    "extensions.ignoreRecommendations": true,
    "window.titleBarStyle": "custom",
    "window.dialogStyle": "custom",
    "window.restoreWindows": "none",
    "codemcp.browser.privateMode": "headless",
    // Local MCP HTTP is off by default; the harness drives the real endpoint, so it asks for it like a user would.
    "codemcp.localHttp.enabled": true,
    // The harness calls native tools through MCP, which only direct mode exposes.
    "codemcp.mcp.mode": "direct",
    ...(o.settings ?? {}),
  };
  writeFileSync(join(user, "User", "settings.json"), JSON.stringify(settings, null, 2));
  const base = [`--user-data-dir=${user}`, `--extensions-dir=${ext}`, "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", "--disable-telemetry"];
  const cli = join(dirname(o.vscodeExe), "bin", /Insiders/.test(o.vscodeExe) ? "code-insiders.cmd" : "code.cmd");
  if (o.vsix) {
    await new Promise((ok, fail) => {
      const p = spawn(cli, [...base, "--install-extension", o.vsix], { shell: process.platform === "win32", stdio: "ignore" });
      p.on("exit", (c) => (c === 0 ? ok() : fail(new Error(`install exited ${c}`))));
    });
  }
  // The global configuration layer of every window is its own: never the real ~/.cm.
  const config = join(work, "config");
  mkdirSync(config);
  // Files the gateway reads when it starts (e.g. OAuth settings) are written before the editor exists.
  o.seed?.({ work, state: join(work, "state"), config, folder });
  // A window covered by another one must still paint, or its screenshots time out.
  const unoccluded = ["--disable-features=CalculateNativeWinOcclusion", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"];
  const args = [...base, `--remote-debugging-port=${port}`, "--new-window", ...(o.extensionDevelopmentPath ? [`--extensionDevelopmentPath=${o.extensionDevelopmentPath}`] : []), "--disable-gpu", ...unoccluded, `--folder-uri=${pathToFileURL(folder).href}`];
  ed.proc = spawn(o.vscodeExe, args, { stdio: "ignore", env: { ...process.env, CODEMCP_STATE_DIR: join(work, "state"), CODEMCP_CONFIG_DIR: config, CODEMCP_MCP_PORT: "0", CODEMCP_VISUAL_FIXTURE: join(work, "fixture.json"), CODEMCP_ASSET_CACHE: process.env.CODEMCP_ASSET_CACHE ?? join(root, ".local/camoufox-cache"), ...(o.env ?? {}) } });
  Object.assign(ed, { port, folder, settingsPath: join(user, "User", "settings.json"), fixturePath: join(work, "fixture.json") });
  // wait for the workbench page
  let page;
  for (let i = 0; i < 120 && !page; i++) {
    await sleep(500);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      page = list.find((t) => t.type === "page" && /workbench/.test(t.url));
    } catch { /* not up yet */ }
  }
  if (!page) throw new Error("the workbench window did not appear");
  ed.page = page;
  ed.cdp = await Cdp.open(page.webSocketDebuggerUrl);
  await ed.cdp.send("Page.enable");
  await ed.cdp.send("Runtime.enable");
  await waitFor(ed, () => `!!document.querySelector('.monaco-workbench .part.activitybar')`, 60000);
  // Without its folder every view shows the no-workspace state, which would pass for the real one.
  await waitFor(ed, `document.title.includes(${JSON.stringify(basename(folder))})`, 30000, "the fixture folder to open");
  if (o.width) await resize(ed, o.width, o.height ?? 900);
}

export async function evaluate(ed, expression) {
  const r = await ed.cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description ?? ""}`);
  return r.result.value;
}

export async function waitFor(ed, expr, ms = 15000, what = expr) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const v = await evaluate(ed, typeof expr === "function" ? expr() : expr); if (v) return v; } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${typeof what === "function" ? what() : what}`);
}

/** Electron has no window-bounds API over CDP: an emulated viewport re-lays out the whole workbench at that size. */
export async function resize(ed, width, height) {
  await ed.cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await sleep(600);
}

const mods = { ctrl: 2, shift: 8, alt: 1 };
export async function key(ed, k, { ctrl, shift, alt, code, vk, text } = {}) {
  const modifiers = (ctrl ? mods.ctrl : 0) | (shift ? mods.shift : 0) | (alt ? mods.alt : 0);
  const base = { modifiers, key: k, code: code ?? k, windowsVirtualKeyCode: vk ?? 0 };
  // Enter and Space activate a button on the character event, so they need `text`.
  // A press that closes the webview holding the focus is never acknowledged: it was delivered, so only that silence is accepted.
  const send = (event) => ed.cdp.send("Input.dispatchKeyEvent", { ...event, ...base }, 5000).catch((e) => { if (!/timed out/.test(e.message)) throw e; });
  await send(text ? { type: "keyDown", text } : { type: "rawKeyDown" });
  await send({ type: "keyUp" });
}
export const typeText = (ed, text) => ed.cdp.send("Input.insertText", { text });

/** Runs a command through the Command Palette by its title (what a user would type). */
export async function runCommand(ed, title) {
  // A focused webview keeps the keystrokes; put the focus back on the workbench itself (an empty stretch of the status bar).
  const sb = await rectOf(ed, ".part.statusbar");
  if (sb) await click(ed, sb.x + sb.width * 0.62, sb.y + sb.height / 2);
  await sleep(200);
  await key(ed, "p", { ctrl: true, shift: true, code: "KeyP", vk: 80 });
  await waitFor(ed, `!!document.querySelector('.quick-input-widget:not([style*="display: none"]) input')`, 8000, "the command palette");
  await sleep(250);
  await typeText(ed, `>${title}`);
  await sleep(700);
  await key(ed, "Enter", { code: "Enter", vk: 13 });
  await sleep(900);
}

export async function click(ed, x, y) {
  await ed.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await ed.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await ed.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

export async function rectOf(ed, selector) {
  return evaluate(ed, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom }; })()`);
}

/** Drags the sash at the sidebar's right edge. The editor clamps to its own minimum width. */
export async function setSidebarWidth(ed, width) {
  const r = await rectOf(ed, ".monaco-workbench .part.sidebar");
  if (!r) throw new Error("no sidebar");
  const y = r.y + r.height / 2;
  const from = r.right;
  const to = r.x + width;
  await ed.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: from, y });
  await ed.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: from, y, button: "left", clickCount: 1 });
  for (let i = 1; i <= 8; i++) await ed.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: from + ((to - from) * i) / 8, y, buttons: 1 });
  await ed.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: to, y, button: "left", clickCount: 1 });
  await sleep(500);
  return (await rectOf(ed, ".monaco-workbench .part.sidebar")).width;
}

export async function screenshot(ed, file, clip) {
  mkdirSync(dirname(file), { recursive: true });
  const r = await ed.cdp.send("Page.captureScreenshot", { format: "png", ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
  writeFileSync(file, Buffer.from(r.data, "base64"));
  return file;
}

/** The webview frames the editor hosts (Control Center): each is its own DevTools target. */
export async function webviewTargets(ed) {
  const list = await (await fetch(`http://127.0.0.1:${ed.port}/json/list`)).json();
  return list.filter((t) => t.type === "iframe" || t.type === "webview" || /vscode-webview/.test(t.url));
}

export async function close(ed) {
  if (ed.closed) return;
  ed.closed = true;
  try { ed.cdp?.close(); } catch { /* gone */ }
  await sleep(500);
  if (ed.proc?.pid) {
    await new Promise((ok) => { const p = spawn("taskkill", ["/pid", String(ed.proc.pid), "/T", "/F"], { stdio: "ignore" }); p.on("exit", ok); p.on("error", ok); });
  }
  await sleep(800);
  try { rmSync(ed.work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* still locked: temp */ }
}

export const vscodeExePath = (version = "1.149.1") => {
  const dir = join(root, "integration-tests/.vscode-test", `vscode-win32-x64-archive-${version}`);
  const p = join(dir, version === "insiders" ? "Code - Insiders.exe" : "Code.exe");
  if (!existsSync(p)) throw new Error(`download it first (node integration-tests/run.mjs --versions ${version}): ${p}`);
  return p;
};


/** Opens an Activity Bar container the way a user does: clicking its icon. */
export async function openActivity(ed, label) {
  const r = await evaluate(ed, `(() => { const e = [...document.querySelectorAll('.part.activitybar .action-item .action-label')].find((x) => (x.getAttribute('aria-label') || '').startsWith(${JSON.stringify(label)})); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2, checked: e.closest('.action-item').classList.contains('checked') }; })()`);
  if (!r) throw new Error(`no Activity Bar item "${label}"`);
  if (!r.checked) await click(ed, r.x, r.y);
  await sleep(1200);
}

/** Calls a tool of the real MCP endpoint of the running gateway (what an MCP client does). */
export async function mcp(ed, name, args = {}) {
  const { readFileSync } = await import("node:fs");
  const ep = JSON.parse(readFileSync(join(ed.work, "state", "mcp-endpoint.json"), "utf8"));
  const r = await fetch(ep.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${ep.token}`, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } }) });
  return (await r.json()).result;
}

const PICK_VISIBLE = `(() => { const w = document.querySelector('.quick-input-widget'); return !!w && w.style.display !== 'none' && w.offsetParent !== null; })()`;
const ROWS = `[...document.querySelectorAll('.quick-input-widget .quick-input-list .monaco-list-row')]`;
const rowByLabel = (label) => `${ROWS}.find((r) => [...r.querySelectorAll('.label-name')].some((n) => n.textContent.trim() === ${JSON.stringify(label)}))`;

/** True while a Quick Pick (the native confirmations and approvals) is open. */
export const pickOpen = (ed) => evaluate(ed, PICK_VISIBLE);

/** Chooses a line of the open Quick Pick by its label like a user would: click the line, which accepts it. */
export async function answerPick(ed, label, ms = 15000) {
  await waitFor(ed, `${PICK_VISIBLE} && !!(${rowByLabel(label)})`, ms, `a Quick Pick with "${label}"`);
  const r = await evaluate(ed, `(() => { const b = ${rowByLabel(label)}; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await click(ed, r.x, r.y);
  await sleep(500);
}

/**
 * The open approval page (a webview whose text carries a "Request ID"; the OAuth consent page has none) as a DevTools session,
 * waiting up to `ms`. The caller closes it.
 */
export async function approvalPage(ed, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const wv = await pageSession(ed, "Request ID|ID yêu cầu").catch(() => undefined);
    if (wv) return wv;
    await sleep(250);
  }
  throw new Error("no approval page opened");
}

/**
 * Answers the approval page like a user: clicks its button (`allowOnce`, `allowSession` or `deny`). The click is deferred so the
 * evaluation answers before the editor closes the page (a closed target never answers).
 */
export async function answerApproval(ed, choice, ms = 20000) {
  const wv = await approvalPage(ed, ms);
  try {
    const ok = await wv.eval(`(() => { const b = document.querySelector('button[data-choice="${choice}"]'); if (!b || b.disabled) return false; setTimeout(() => b.click(), 30); return true; })()`);
    if (!ok) throw new Error(`the approval page has no enabled ${choice} button`);
  } finally { wv.close(); }
  await sleep(500);
}

/** The Quick Pick state and the text of every toast on screen: an approval must never need either (other toasts, e.g. an outcome, may linger). */
export const promptSurfaces = (ed) => evaluate(ed, `(() => { const q = document.querySelector('.quick-input-widget'); const quick = !!q && q.style.display !== 'none' && q.offsetParent !== null; const toasts = [...document.querySelectorAll('.notifications-toasts .notification-toast')].map((t) => t.innerText); return { quick, toasts }; })()`);

/** The text of the open Quick Pick (title, information lines, choices), or null when none is open. */
export const pickText = (ed) => evaluate(ed, `(() => { const w = document.querySelector('.quick-input-widget'); return w && w.style.display !== 'none' && w.offsetParent !== null ? w.innerText : null; })()`);

/** Switches the color theme of the running window by editing its settings; the editor applies it live. */
export async function setTheme(ed, theme) {
  const s = JSON.parse(readFileSync(ed.settingsPath, "utf8"));
  s["workbench.colorTheme"] = THEMES[theme];
  writeFileSync(ed.settingsPath, JSON.stringify(s, null, 2));
  const cls = { dark: "vs-dark", light: "vs", hc: "hc-black", hcLight: "hc-light" }[theme];
  await waitFor(ed, `document.querySelector('.monaco-workbench').classList.contains('${cls}')`, 20000, `theme ${theme}`);
  await sleep(1200);
}

/** Replaces parts of the shown state with a fixture (development builds only; see src/ui/presentation/fixture.ts). */
export async function setFixture(ed, patch) {
  writeFileSync(ed.fixturePath, patch === undefined ? "" : JSON.stringify(patch));
  await sleep(1400);
}

/**
 * A webview frame as its own DevTools session, for measuring what the page really laid out. `match` (a regular expression source)
 * selects by the page text; `where` (an expression) selects by the first webview for which it is truthy.
 */
export async function pageSession(ed, match, where) {
  const list = await (await fetch(`http://127.0.0.1:${ed.port}/json/list`)).json();
  for (const t of list.filter((x) => x.type === "iframe" && /vscode-webview/.test(x.url))) {
    const cdp = await Cdp.open(t.webSocketDebuggerUrl);
    // A frame that is still being created can leave a command unanswered: give up on it quickly and try the next one.
    try { await cdp.send("Runtime.enable", {}, 4000); } catch { cdp.close(); continue; }
    const session = { cdp, on: (m, fn) => cdp.on(m, fn), eval: async (expr, ms) => { const r = await cdp.send("Runtime.evaluate", { expression: `(() => { const D = (document.querySelector("iframe")?.contentDocument) ?? document; const W = (document.querySelector("iframe")?.contentWindow) ?? window; return (function (document, window) { return (${expr}); })(D, W); })()`, returnByValue: true, awaitPromise: true }, ms); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; }, close: () => cdp.close() };
    // With `match` (a regular expression source) only the webview whose text matches is returned: several can be open.
    if (where !== undefined) { if (await session.eval(where, 4000).catch(() => false)) return session; session.close(); continue; }
    // Without a selector the sidebar view is skipped: it is a webview too, and callers mean the page in the editor area.
    if (match === undefined) { if (await session.eval("!document.querySelector('.sb, .sb-skeleton')", 4000).catch(() => false)) return session; session.close(); continue; }
    const text = await session.eval("document.body ? document.body.innerText : ''", 4000).catch(() => "");
    if (new RegExp(match).test(text)) return session;
    session.close();
  }
  return undefined;
}

/** The words of the sidebar view; empty while it is not there. */
export async function sidebarText(ed) {
  const page = await pageSession(ed, undefined, "!!document.querySelector('.sb')");
  if (!page) return "";
  try { return await page.eval("document.body.innerText"); } finally { page.close(); }
}

export async function waitSidebar(ed, pattern, ms = 15000, what = String(pattern)) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pattern.test(await sidebarText(ed).catch(() => ""))) return;
    await sleep(300);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Clicks a row of the sidebar view by the start of its title, like a user pointing at it. */
export async function clickRow(ed, labelPrefix) {
  const page = await pageSession(ed, undefined, "!!document.querySelector('.sb')");
  if (!page) throw new Error("no sidebar view");
  try {
    await page.eval(`(() => { const row = [...document.querySelectorAll('.sb-title, .sb-inline, .sb-btn')].find((x) => x.textContent.startsWith(${JSON.stringify(labelPrefix)})); if (!row) throw new Error('no sidebar row'); row.click(); return true; })()`);
  } finally { page.close(); }
  await sleep(900);
}

/** The counters the extension writes while a fixture is attached (fetches, change notifications, sidebar redraws). */
export function stats(ed) {
  try { return JSON.parse(readFileSync(`${ed.fixturePath}.stats.json`, "utf8")); } catch { return undefined; }
}

export const endpointToken = (ed) => { try { return JSON.parse(readFileSync(join(ed.work, "state", "mcp-endpoint.json"), "utf8")).token; } catch { return undefined; } };

/**
 * Gives the webview (Control Center, approval, consent) an exact CSS-pixel size inside the real editor: the frame the editor hosts
 * is resized, so container queries, media queries and ResizeObservers all see the new size. A webview target has no Emulation
 * domain of its own, and the workbench cannot be made as narrow as a narrow panel.
 */
export async function setWebviewSize(ed, width, height) {
  await evaluate(ed, `(() => { document.querySelectorAll("iframe[data-qa-editor]").forEach((f) => f.removeAttribute("data-qa-editor")); ${EDITOR_WEBVIEW}?.setAttribute("data-qa-editor", ""); let s = document.getElementById("qa-webview-size"); if (!s) { s = document.createElement("style"); s.id = "qa-webview-size"; document.head.append(s); } s.textContent = "iframe[data-qa-editor] { width: ${width}px !important; height: ${height}px !important; }"; })()`);
  await sleep(450);
}
export const clearWebviewSize = (ed) => evaluate(ed, `document.getElementById("qa-webview-size")?.remove()`);
/** The page in the editor area: the visible webview that starts right of the sidebar (the sidebar view is a webview too). */
const EDITOR_WEBVIEW = `[...document.querySelectorAll("iframe.webview.ready")].filter((x) => x.getBoundingClientRect().width > 0 && x.getBoundingClientRect().x >= (document.querySelector(".part.editor")?.getBoundingClientRect().x ?? 0) - 4)[0]`;
/** The editor's webview frame in workbench coordinates (screenshots are clipped to it). */
export const webviewRect = (ed) => evaluate(ed, `(() => { const f = ${EDITOR_WEBVIEW}; if (!f) return null; const r = f.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);

// ---- semantic helpers for the React pages (roles, aria-labels and the data-key attributes the components keep) ----------------

/** The Control Center frame once the React app has drawn its title. */
export async function ccPage(ed, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const p = await pageSession(ed).catch(() => undefined);
    if (p) { const ok = await p.eval(`!!document.querySelector("#page-title")`).catch(() => false); if (ok) return p; p.close(); }
    await sleep(250);
  }
  throw new Error("the Control Center page did not render");
}
/** Runs `fn(page)` against the Control Center frame and closes the session. */
export async function withCC(ed, fn) { const p = await ccPage(ed); try { return await fn(p); } finally { p.close(); } }
/** The text of the page's main region. */
export const mainText = (ed) => withCC(ed, (p) => p.eval(`document.querySelector("main").innerText`));
/** Opens a Radix menu or popover trigger the way a pointer does (it opens on pointerdown, not on click). */
export const openTrigger = (p, selector) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return false; e.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })); return true; })()`);

/** Opens a section like a user: a header tab or menu item whose route is `label` or whose text contains it. */
export async function navTo(ed, label, settle = 1500) {
  await withCC(ed, async (p) => {
    const pick = `(() => { const want = ${JSON.stringify(label)}; const b = [...document.querySelectorAll('[data-key^="nav:"]')].find((e) => e.dataset.key === "nav:" + want || e.textContent.includes(want)); if (!b) return false; b.click(); return true; })()`;
    if (await p.eval(pick)) return;
    const groups = await p.eval(`[...document.querySelectorAll('[data-key^="group:"]')].map((e) => e.dataset.key)`);
    for (const g of groups) {
      await openTrigger(p, `[data-key="${g}"]`);
      await sleep(300);
      if (await p.eval(pick)) return;
      await p.eval(`(() => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return true; })()`);
      await sleep(200);
    }
    throw new Error(`no navigation entry "${label}" (a narrow page has only "Find a page")`);
  });
  await sleep(settle);
}
/**
 * Presses the first enabled control of `scope` whose text starts with `text`: buttons, tabs and links. A control the host
 * disabled (aria-disabled or disabled) is never pressed. Returns false when none matches.
 */
export const pressText = (p, text, scope = "main") => p.eval(`(() => { const s = ${JSON.stringify(scope)}; const b = [...document.querySelectorAll(s + " button, " + s + " [role=tab], " + s + " a[href]")].find((e) => e.textContent.trim().startsWith(${JSON.stringify(text)}) && e.getAttribute("aria-disabled") !== "true" && !e.disabled); if (!b) return false; b.click(); return true; })()`);

// ---- confirmations ------------------------------------------------------------------------------------------------------------
// A command run from the palette or the sidebar asks in the editor's modal dialog; a button of a Control Center page asks in the
// page's own dialog. Both are read and answered by their visible words.
const MODAL = `[...document.querySelectorAll('.monaco-dialog-box')].find((e) => e.getBoundingClientRect().width > 0)`;
const PAGE_DIALOG = `[...document.querySelectorAll('[role=alertdialog],[role=dialog]')].find((e) => e.getBoundingClientRect().width > 0)`;
// A choice dialog lists options (label first, then its description); the other dialogs have buttons.
const press = (box, label) => `(() => { const d = ${box}; const want = ${JSON.stringify(label)}; const b = [...(d?.querySelectorAll('[role=option]') ?? [])].find((x) => x.textContent.trim().startsWith(want)) ?? [...(d?.querySelectorAll('button, a.monaco-button') ?? [])].find((x) => x.textContent.trim() === want); if (!b) return false; b.click(); return true; })()`;

/** The words of the editor's modal dialog, once it is open. */
export const modalText = (ed, ms = 15000) => waitFor(ed, `(${MODAL})?.innerText`, ms, "a modal dialog");
export async function answerModal(ed, label, ms = 15000) {
  await waitFor(ed, press(MODAL, label), ms, `a modal dialog button "${label}"`);
  await sleep(500);
}
const inPage = async (ed, expr, ms, what) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await withCC(ed, (p) => p.eval(expr)).catch(() => undefined);
    if (v) return v;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
};
/** The words of the Control Center's own dialog, once it is open. */
export const pageDialogText = (ed, ms = 10000) => inPage(ed, `(${PAGE_DIALOG})?.innerText`, ms, "a page dialog");
export async function answerPageDialog(ed, label, ms = 10000) {
  await inPage(ed, press(PAGE_DIALOG, label), ms, `a page dialog button "${label}"`);
  await sleep(500);
}
