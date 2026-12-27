// Shared by the DR6 passes. Every pass is one process with its own VS Code window(s): own user data, extensions,
// CODEMCP_STATE_DIR, CODEMCP_CONFIG_DIR, workspace, debug port and --out folder (all from harness.launch), so passes run
// side by side. The build under test (dist + gateway, or --vsix) is read-only and fingerprinted into each report.
// Common flags: --out <dir> (required) --locale en|vi --theme dark|light|hc|hcLight --version 1.151.1 --vsix <file>
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ccPage, clearWebviewSize, click, close, evaluate, key, launch, navTo, openActivity, pageSession, root, setSidebarWidth, setWebviewSize, sleep, typeText, vscodeExePath, webviewRect, withCC } from "./harness.mjs";
import { arg, command, report, words } from "./dr5-kit.mjs";

export const OUT = arg("--out");
if (!OUT) throw new Error("--out is required");
export const LOCALE = arg("--locale", "en");
export const THEME = arg("--theme", "dark");
export const t = (k) => words(LOCALE, k);

let nls;
/** A Command Palette title by command id (VS Code itself stays English in these windows). */
export function title(id) {
  nls ??= JSON.parse(readFileSync(join(root, "extensions/codemcp/package.nls.json"), "utf8"));
  const v = nls[`command.${id}.title`];
  if (v === undefined) throw new Error(`no command title for ${id}`);
  return `CodeMCP: ${v}`;
}

function buildId() {
  const vsix = arg("--vsix");
  const files = vsix ? [vsix] : ["extensions/codemcp/dist/extension.js", "extensions/codemcp/dist/app", `extensions/codemcp/bin/codemcp-gateway${process.platform === "win32" ? ".exe" : ""}`].map((f) => join(root, f));
  const hash = createHash("sha1");
  const stamps = [];
  for (const f of files) {
    if (!existsSync(f)) { stamps.push(`${f} missing`); continue; }
    const s = statSync(f);
    hash.update(`${f}|${s.size}|${s.mtimeMs}`);
    if (s.isFile() && s.size < 4e7) hash.update(readFileSync(f));
    stamps.push(`${f.slice(root.length + 1)} ${new Date(s.mtimeMs).toISOString()}`);
  }
  return { id: hash.digest("hex").slice(0, 12), files: stamps };
}

export function start(name) {
  const log = report(OUT, `DR6 ${name} · ${LOCALE} ${THEME}`);
  log.note("build", buildId());
  return log;
}

/** A new isolated window with CodeMCP active. `settings`/`seed` as in harness.launch. */
export async function openWindow({ settings = {}, seed, width = 1900, height = 1000, locale = LOCALE, theme = THEME } = {}) {
  const vsix = arg("--vsix");
  const ed = await launch({ vscodeExe: vscodeExePath(arg("--version", "1.151.1")), ...(vsix ? { vsix } : { extensionDevelopmentPath: join(root, "extensions/codemcp") }), width, height, theme, seed, settings: { "codemcp.language": locale, "files.simpleDialog.enable": true, ...settings } });
  ed.locale = locale;
  try {
    await sleep(5000);
    await openActivity(ed, "CodeMCP");
    await setSidebarWidth(ed, 260);
    await command(ed, "CodeMCP: Activate Here");
    await sleep(2500);
  } catch (e) { await close(ed); throw e; }
  return ed;
}

/** Runs one step; a thrown error is one failed row with a screenshot, and the pass goes on. */
export async function step(ed, log, name, fn) {
  try { return await fn(); }
  catch (e) { log.fail(name, e); await log.shot(ed, `fail-${name.replace(/[^a-z0-9]+/gi, "-")}`).catch(() => undefined); return undefined; }
}

export const SURF = { sidebar: "!!document.querySelector('.sb')", cc: "!!document.querySelector('#page-title')", form: "!!document.querySelector('.cm-editor')", approval: "!!document.querySelector('.cc-decision-page')" };

export async function withSurface(ed, surface, fn, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const p = await pageSession(ed, undefined, SURF[surface]).catch(() => undefined);
    if (p) { try { return await fn(p); } finally { p.close(); } }
    await sleep(250);
  }
  throw new Error(`no ${surface} webview`);
}

/** Opens a Control Center route like a user. */
export async function center(ed, route) {
  await command(ed, "CodeMCP: Open Control Center");
  (await ccPage(ed)).close();
  await navTo(ed, route);
}

/**
 * Presses the control whose data-key starts with `action` (an action id, optionally holding `target`), opening row and
 * header menus when it is not on screen. Radix menus open on pointerdown.
 */
export async function pressAction(ed, action, target = "") {
  const direct = `(() => { const e = [...document.querySelectorAll('[data-key]')].find((x) => x.dataset.key.startsWith(${JSON.stringify(action)}) && x.dataset.key.includes(${JSON.stringify(target)}) && x.getBoundingClientRect().width > 0 && !x.disabled && x.getAttribute('aria-disabled') !== 'true' && !x.hasAttribute('data-disabled')); if (!e) return false; setTimeout(() => e.click(), 30); return true; })()`;
  const ok = await withCC(ed, async (p) => {
    if (await p.eval(direct)) return true;
    const menus = await p.eval(`document.querySelectorAll('[data-key^="menu:"]').length`);
    for (let i = 0; i < menus; i++) {
      await p.eval(`(() => { const m = document.querySelectorAll('[data-key^="menu:"]')[${i}]; m?.scrollIntoView({ block: 'center' }); m?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' })); return true; })()`);
      await sleep(400);
      if (await p.eval(direct)) return true;
      await p.eval(`(() => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true; })()`);
      await sleep(250);
    }
    return false;
  });
  if (!ok) throw new Error(`no control ${action} ${target}`);
  await sleep(900);
}

/** The visible dialog of a webview surface: its words, or null. */
export const DIALOG = `[...document.querySelectorAll('[role=alertdialog],[role=dialog]')].find((e) => e.getBoundingClientRect().width > 0)`;
export const surfaceDialog = (ed, surface) => withSurface(ed, surface, (p) => p.eval(`(${DIALOG})?.innerText ?? null`), 4000).catch(() => null);

/** The editor tab whose label holds `text`, activated by a click. */
export async function focusTab(ed, text) {
  const at = await evaluate(ed, `(() => { const e = [...document.querySelectorAll('.part.editor .tab')].find((x) => (x.getAttribute('aria-label') ?? '').includes(${JSON.stringify(text)}) || x.textContent.includes(${JSON.stringify(text)})); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + 24, y: r.y + r.height / 2 }; })()`);
  if (!at) throw new Error(`no tab "${text}"`);
  await click(ed, at.x, at.y);
  await sleep(1000);
}

// ---- geometry ------------------------------------------------------------------------------------------------------------------

/** Horizontal overflow, content past the right edge and text cut without a title, measured inside the webview. */
export const GEOMETRY = `(() => {
  const vw = document.documentElement.clientWidth, style = (e) => window.getComputedStyle(e);
  const scrollable = (e) => { for (let n = e.parentElement; n && n !== document.body; n = n.parentElement) if (/(auto|scroll|hidden)/.test(style(n).overflowX)) return true; return false; };
  const name = (e) => (e.dataset.key || e.dataset.field || e.tagName.toLowerCase()) + ' "' + e.textContent.trim().slice(0, 40) + '"';
  const all = [...document.body.querySelectorAll('*')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && style(e).visibility !== 'hidden'; });
  const outside = all.filter((e) => e.getBoundingClientRect().right > vw + 1 && !scrollable(e)).slice(0, 6).map(name);
  const clipped = all.filter((e) => e.matches('button, label, h1, h2, a, [role=tab]') && e.scrollWidth > e.clientWidth + 1 && style(e).overflowX === 'hidden' && !e.title && !e.closest('[title]')).slice(0, 6).map(name);
  return { width: vw, hscroll: document.documentElement.scrollWidth - vw, outside, clipped };
})()`;

/** Measures `surface` at each width, screenshots it and records one row per width. */
export async function measure(ed, log, surface, name, widths = [640, 1440], { shot = true } = {}) {
  for (const width of widths) {
    await setWebviewSize(ed, width, 900);
    await sleep(600);
    const g = await withSurface(ed, surface, (p) => p.eval(GEOMETRY));
    log.check(`geometry ${name} ${width}`, g.hscroll <= 1 && g.outside.length === 0 && g.clipped.length === 0, g);
    if (shot) await log.shot(ed, `${name}__${LOCALE}__${THEME}__${width}`, await webviewRect(ed));
  }
  await clearWebviewSize(ed);
}

/** Types into one control of a webview surface as a user does (focus by click, select all, insert). */
export async function typeAt(ed, surface, selector, text) {
  const r = await withSurface(ed, surface, (p) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({ block: 'center' }); e.focus(); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`));
  if (!r) throw new Error(`no control ${selector}`);
  const f = surface === "sidebar" ? await sidebarRect(ed) : await webviewRect(ed);
  await click(ed, f.x + r.x, f.y + r.y);
  await key(ed, "a", { ctrl: true, code: "KeyA", vk: 65 });
  await typeText(ed, text);
  await sleep(500);
}

/** The sidebar webview frame in workbench coordinates. */
export const sidebarRect = (ed) => evaluate(ed, `(() => { const left = document.querySelector('.part.editor')?.getBoundingClientRect().x ?? 9999; const f = [...document.querySelectorAll('iframe.webview.ready')].find((x) => { const r = x.getBoundingClientRect(); return r.width > 0 && r.right <= left + 4; }); if (!f) return null; const r = f.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);

// ---- keyboard and focus ----------------------------------------------------------------------------------------------------------

export const tab = (ed, back = false) => key(ed, "Tab", { code: "Tab", vk: 9, shift: back });
export const arrow = (ed, dir) => key(ed, `Arrow${dir}`, { code: `Arrow${dir}`, vk: { Left: 37, Up: 38, Right: 39, Down: 40 }[dir] });
export const escape = (ed) => key(ed, "Escape", { code: "Escape", vk: 27 });
export const enter = (ed) => key(ed, "Enter", { code: "Enter", vk: 13, text: "\r" });
export const space = (ed) => key(ed, " ", { code: "Space", vk: 32, text: " " });

/**
 * The focused element of a webview and every ring drawn for it: outline or box shadow on itself, its pseudo elements and
 * up to three ancestors, or a border in the focus token. Colors are resolved to RGBA through a canvas.
 */
export const FOCUS = `(() => {
  const e = document.activeElement;
  if (!e || e === document.body) return null;
  const style = (x, p) => window.getComputedStyle(x, p);
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  const rgba = (c) => { g.clearRect(0, 0, 1, 1); g.fillStyle = 'rgba(0,0,0,0)'; g.fillStyle = c; g.fillRect(0, 0, 1, 1); return [...g.getImageData(0, 0, 1, 1).data]; };
  const probe = document.createElement('span'); probe.style.color = 'var(--ds-focus)'; document.body.append(probe);
  const token = rgba(style(probe).color); probe.remove();
  const same = (c) => c[3] > 20 && Math.abs(c[0] - token[0]) < 14 && Math.abs(c[1] - token[1]) < 14 && Math.abs(c[2] - token[2]) < 14;
  const layers = (value) => value.split(/,(?![^(]*\\))/).map((s) => s.trim());
  const ringsOf = (x, pseudo) => {
    const s = style(x, pseudo), out = [];
    if (pseudo && s.content === 'none') return out;
    if (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) { const c = rgba(s.outlineColor); if (c[3] > 20) out.push({ kind: 'outline', color: c, reach: parseFloat(s.outlineWidth) + parseFloat(s.outlineOffset) }); }
    if (s.boxShadow !== 'none') for (const layer of layers(s.boxShadow)) {
      const m = layer.match(/^(.*?\\))\\s*(.*)$/); if (!m) continue;
      const c = rgba(m[1]); const n = (m[2].match(/-?[\\d.]+px/g) ?? []).map(parseFloat);
      if (c[3] > 20 && n.some((v) => v !== 0) && same(c)) out.push({ kind: 'shadow', color: c, reach: /inset/.test(layer) ? 0 : (n[3] ?? 0) + (n[2] ?? 0) });
    }
    return out;
  };
  const rings = [];
  let n = e;
  for (let depth = 0; n && n !== document.body && depth < 4; depth++, n = n.parentElement) {
    const own = [...ringsOf(n), ...ringsOf(n, '::after'), ...ringsOf(n, '::before')].filter((r) => depth === 0 || same(r.color));
    if (own.length === 0 && same(rgba(style(n).borderTopColor)) && parseFloat(style(n).borderTopWidth) > 0) own.push({ kind: 'border', color: token, reach: 0 });
    if (own.length > 0) rings.push({ depth, el: n, list: own });
  }
  const clipped = [];
  for (const ring of rings) {
    const reach = Math.max(0, ...ring.list.map((r) => r.reach));
    const r = ring.el.getBoundingClientRect();
    for (let a = ring.el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      const s = style(a);
      if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
      const c = a.getBoundingClientRect();
      if (r.left - reach < c.left - 0.5 || r.right + reach > c.right + 0.5 || r.top - reach < c.top - 0.5 || r.bottom + reach > c.bottom + 0.5) { clipped.push({ by: a.className.toString().slice(0, 60), reach }); break; }
    }
  }
  const box = e.getBoundingClientRect();
  return {
    id: [e.tagName, e.getAttribute('role') ?? '', e.dataset.key ?? e.dataset.field ?? e.dataset.focus ?? e.dataset.choice ?? e.id, e.getAttribute('aria-label') ?? e.textContent.trim().slice(0, 40)].join('|'),
    tag: e.tagName, role: e.getAttribute('role'), type: e.type ?? null, selected: e.getAttribute('aria-selected'), checked: e.getAttribute('aria-checked'),
    size: [Math.round(box.width * 2) / 2, Math.round(box.height * 2) / 2],
    token, hc: /vscode-high-contrast/.test(document.body.className),
    rings: rings.map((r) => ({ depth: r.depth, kinds: r.list.map((x) => x.kind), colors: r.list.map((x) => x.color.slice(0, 3).join(',')), ok: r.list.some((x) => same(x.color)) })),
    clipped,
  };
})()`;

/** Why the focus indicator of `f` breaks the contract (audit 12); empty when it is right. */
export function focusProblems(f) {
  if (!f) return ["nothing focused"];
  const out = [];
  if (f.rings.length === 0) out.push("no ring");
  else if (!f.rings.some((r) => r.ok)) out.push(`ring not in --ds-focus ${f.token.slice(0, 3)}: ${f.rings.map((r) => r.colors.join(";")).join(" ")}`);
  if (f.rings.length > 1) out.push(`${f.rings.length} rings (double ring)`);
  if (f.clipped.length > 0) out.push(`clipped by ${f.clipped[0].by}`);
  const [r, g, b] = f.token;
  if (!f.hc && !(r > b + 40 && r > g)) out.push(`--ds-focus is not peach/orange: ${r},${g},${b}`);
  return out;
}

export const focused = (ed, surface) => withSurface(ed, surface, (p) => p.eval(FOCUS));

/** Tabs through a surface until it wraps (or `max`), checking every stop; returns the visited ids in order. */
export async function tabWalk(ed, log, surface, name, { max = 60, shots = 3 } = {}) {
  const seen = [];
  const bad = [];
  let shot = 0;
  for (let i = 0; i < max; i++) {
    await tab(ed);
    await sleep(120);
    const f = await focused(ed, surface);
    if (!f) continue;
    if (seen.some((s) => s.id === f.id)) break;
    seen.push(f);
    const problems = focusProblems(f);
    if (problems.length > 0) bad.push({ id: f.id, problems });
    if (shot < shots && (problems.length > 0 || /tab|checkbox|radio|switch|combobox|INPUT/.test(`${f.role} ${f.tag}`))) { await log.shot(ed, `focus-${name}-${++shot}__${LOCALE}__${THEME}`, await evaluate(ed, "({ x: 0, y: 0, width: window.innerWidth, height: window.innerHeight })")); }
  }
  log.check(`focus ${name}: every Tab stop has one unclipped token ring`, seen.length > 0 && bad.length === 0, { stops: seen.length, bad: bad.slice(0, 12) });
  return seen.map((s) => s.id);
}

/** Shift+Tab walks back over the same stops in reverse order. */
export async function backWalk(ed, log, surface, name, forward) {
  if (forward.length < 3) return log.skip(`focus ${name}: Shift+Tab`, "fewer than three stops");
  const start = (await focused(ed, surface))?.id;
  const from = forward.indexOf(start);
  const back = [];
  const n = Math.min(5, forward.length - 1);
  for (let i = 0; i < n; i++) { await tab(ed, true); await sleep(120); back.push((await focused(ed, surface))?.id); }
  const at = from < 0 ? forward.length : from;
  const expected = Array.from({ length: n }, (_, i) => forward[(at - 1 - i + forward.length * 2) % forward.length]);
  log.check(`focus ${name}: Shift+Tab is the reverse of Tab`, from < 0 ? back.every((id) => forward.includes(id)) : JSON.stringify(back) === JSON.stringify(expected), { start, back, expected });
}

export { arg, ccPage, clearWebviewSize, click, close, command, evaluate, key, navTo, root, setSidebarWidth, setWebviewSize, sleep, typeText, webviewRect, withCC };
