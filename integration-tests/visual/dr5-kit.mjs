// Shared by the DR5 passes: one isolated window, the form editors (how to reach and fill each), the write probe and the report.
// Editors are reached like a user reaches them (Control Center button or Command Palette); adjust ENTRIES when an entry point
// moves. Labels are l10n keys resolved for the window's locale.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ccPage, click, close, evaluate, key, launch, navTo, openActivity, pageSession, pressText, root, screenshot, setSidebarWidth, sleep, typeText, vscodeExePath, webviewRect } from "./harness.mjs";

export const arg = (flag, dflt) => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : dflt; };
export const has = (flag) => process.argv.includes(flag);
export const list = (flag, dflt) => arg(flag, dflt).split(",").filter(Boolean);

const L10N = {};
/** The words of a key in the window's locale (English when the Vietnamese file lacks it). */
export function words(locale, k) {
  L10N.en ??= JSON.parse(readFileSync(join(root, "extensions/codemcp/l10n/en.json"), "utf8"));
  L10N.vi ??= JSON.parse(readFileSync(join(root, "extensions/codemcp/l10n/vi.json"), "utf8"));
  const v = L10N[locale]?.[k] ?? L10N.en[k];
  if (v === undefined) throw new Error(`no l10n key ${k} (was the entry point renamed? update ENTRIES in dr5-kit.mjs)`);
  return v;
}

/**
 * How each editor is opened: `cc` a Control Center route then buttons to press (l10n keys; a key that is a tab or a heading
 * link may be `optional`), or `cmd` a Command Palette title (VS Code itself stays English). `needs` names editors that must
 * have created an object first. `fill` overrides the generic filling by data-field id.
 */
export const ENTRIES = {
  bearer: { cc: "authentication", press: ["presentation.auth.manage_tokens", "presentation.tokens.create_token"] },
  gateway: { cmd: "CodeMCP: Add a Custom Model Gateway" },
  // A keyless profile exists only for a custom gateway: made from the form itself, which also checks the hand-back.
  profile: { cmd: "CodeMCP: Add Model Endpoint", before: customProvider },
  model: { cmd: "CodeMCP: Add Model to an Endpoint", needs: ["profile"] },
  routing: { cc: "subagent", tab: ["presentation.subagent_page.routing_and_limits"], press: ["presentation.model_api_page.edit_models"], needs: ["model"] },
  named: { cc: "connections", tab: ["presentation.connections_page.cloudflare_named"], press: ["presentation.connections_page.edit"] },
  "oauth-client": { cmd: "CodeMCP: Create OAuth Client for a Connector" },
  "mcp-server": { cmd: "CodeMCP: Capabilities: Add MCP Server" },
};
export const KINDS = Object.keys(ENTRIES);

/** A new isolated window: own user data, extensions, gateway state, workspace, global
 * configuration directory (never the real ~/.cm) and debug port. */
export async function openWindow({ locale = "en", theme = "dark", settings = {}, width = 1900, height = 1000, seed } = {}) {
  const vsix = arg("--vsix");
  const ed = await launch({ vscodeExe: vscodeExePath(arg("--version", "1.151.1")), ...(vsix ? { vsix } : { extensionDevelopmentPath: join(root, "extensions/codemcp") }), width, height, theme, seed, settings: { "codemcp.language": locale, "files.simpleDialog.enable": true, ...settings } });
  ed.locale = locale;
  // The window's own global configuration directory, inside its work folder (harness.mjs).
  ed.config = join(ed.work, "config");
  try {
    await sleep(5000);
    await openActivity(ed, "CodeMCP");
    await setSidebarWidth(ed, 260);
    await command(ed, "CodeMCP: Activate Here");
    await sleep(2500);
  } catch (e) { await close(ed); throw e; }
  return ed;
}
export { close };

/** Runs a Command Palette entry by its exact title: recently used commands that merely resemble it are listed first. */
export async function command(ed, title) {
  const sb = await evaluate(ed, `(() => { const r = document.querySelector('.part.statusbar')?.getBoundingClientRect(); return r ? { x: r.x + r.width * 0.62, y: r.y + r.height / 2 } : null; })()`);
  if (sb) await click(ed, sb.x, sb.y);
  await sleep(200);
  await key(ed, "p", { ctrl: true, shift: true, code: "KeyP", vk: 80 });
  await sleep(500);
  await typeText(ed, `>${title}`);
  const row = `[...document.querySelectorAll('.quick-input-widget .monaco-list-row')].find((r) => (r.getAttribute('aria-label') ?? '').split(', ')[0] === ${JSON.stringify(title)} || r.querySelector('.label-name')?.textContent.trim() === ${JSON.stringify(title)})`;
  let at;
  for (let i = 0; i < 30 && !at; i++) { await sleep(200); at = await evaluate(ed, `(() => { const e = ${row}; if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`); }
  if (!at) { await key(ed, "Escape", { code: "Escape", vk: 27 }); throw new Error(`no command "${title}" in the palette`); }
  await click(ed, at.x, at.y);
  await sleep(900);
}

// ---- the form editor tab -------------------------------------------------------------------------------------------------------

/** The visible form editor as its own DevTools session, or undefined. The caller closes it. */
export const formSession = (ed) => pageSession(ed, undefined, "!!document.querySelector('.cm-editor')");
export async function withForm(ed, fn, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const p = await formSession(ed).catch(() => undefined);
    if (p) { try { return await fn(p); } finally { p.close(); } }
    await sleep(250);
  }
  throw new Error("no form editor on screen");
}
// A frame disposed by the click just made (the form closed on apply) never answers: that is "no form", not a failure.
const gone = (e) => { if (!/timed out|closed|destroyed/i.test(String(e?.message))) throw e; return undefined; };
export const tryForm = async (ed, fn) => { const p = await formSession(ed).catch(() => undefined); if (!p) return undefined; try { return await fn(p).catch(gone); } finally { p.close(); } };
const tryCenter = async (ed, fn) => { const p = await pageSession(ed, undefined, "!!document.querySelector('#page-title')").catch(() => undefined); if (!p) return undefined; try { return await fn(p).catch(gone); } finally { p.close(); } };

/** What the form shows right now. */
export const formState = (ed) => tryForm(ed, (p) => p.eval(`(() => {
  const q = (s) => document.querySelector(s);
  return { heading: q('.cm-editor h1')?.textContent ?? '', pending: !!q('.cm-editor-pending'), review: !!q('[data-key="editor:confirm"]'), conflict: !!q('[data-key="editor:rebase"]'),
    gone: !!q('.cm-editor') && !q('.cm-editor-foot'), banner: q('.cm-editor-banner')?.textContent ?? '', submitDisabled: q('[data-key="editor:submit"]')?.disabled ?? null,
    values: Object.fromEntries([...document.querySelectorAll('.cm-editor input, .cm-editor textarea')].map((e, i) => [e.closest('[data-field]')?.dataset.field ?? e.id ?? i, e.type === 'password' ? '<password>' : e.value])) };
})()`));

export const pressKey = async (ed, name) => {
  if (!await tryForm(ed, (p) => p.eval(`(() => { const b = document.querySelector('[data-key="editor:${name}"]'); if (!b || b.disabled) return false; setTimeout(() => b.click(), 30); return true; })()`))) return false;
  await sleep(600);
  return true;
};

/** Puts keyboard focus inside the form's webview, so scoped shortcuts reach the workbench as the user's would. */
export async function focusForm(ed) {
  const r = await webviewRect(ed);
  if (!r) throw new Error("no editor webview");
  await click(ed, r.x + Math.min(r.width, 640) / 2, r.y + 8);
  await sleep(300);
}
export const ctrlS = (ed) => key(ed, "s", { ctrl: true, code: "KeyS", vk: 83 });
export const ctrlW = (ed) => key(ed, "w", { ctrl: true, code: "KeyW", vk: 87 });

/** A dialog the host asked in the form, the Control Center, the workbench or a Quick Pick: its words, or null. */
export async function dialogText(ed) {
  const inForm = await tryForm(ed, (p) => p.eval(`[...document.querySelectorAll('[role=dialog],[role=alertdialog]')].find((e) => e.getBoundingClientRect().width > 0)?.innerText ?? null`));
  if (inForm) return inForm;
  // The "continue a draft?" question of a Control Center button is the page's own dialog.
  const inCenter = await tryCenter(ed, (p) => p.eval(`[...document.querySelectorAll('[role=dialog],[role=alertdialog]')].find((e) => e.getBoundingClientRect().width > 0)?.innerText ?? null`));
  if (inCenter) return inCenter;
  return evaluate(ed, `(() => { const m = [...document.querySelectorAll('.monaco-dialog-box')].find((e) => e.getBoundingClientRect().width > 0); if (m) return m.innerText; const q = document.querySelector('.quick-input-widget'); return q && q.style.display !== 'none' && q.offsetParent !== null ? q.innerText : null; })()`);
}
/** Chooses the option or button starting with `label`, wherever the dialog is. False when there is none. */
export async function answer(ed, label, { last = false } = {}) {
  // The page's own choice dialog is a list of radio labels confirmed by its last button.
  const radio = `(() => { const o = [...document.querySelectorAll('[role=dialog] label')].filter((e) => e.textContent.trim().startsWith(${JSON.stringify(label)})).at(${last ? -1 : 0}); if (!o) return false; o.click(); return true; })()`;
  const surface = await tryForm(ed, (p) => p.eval(radio)) ? tryForm : await tryCenter(ed, (p) => p.eval(radio)) ? tryCenter : undefined;
  if (surface) {
    await sleep(300);
    await surface(ed, (p) => p.eval(`(() => { const b = [...document.querySelectorAll('[role=dialog] button')].filter((x) => x.getBoundingClientRect().width > 0).at(-1); setTimeout(() => b?.click(), 30); return true; })()`));
    await sleep(700);
    return true;
  }
  const expr = `(() => { const want = ${JSON.stringify(label)}; const all = [...document.querySelectorAll('[role=dialog] button, [role=dialog] [role=option], [role=alertdialog] button, .monaco-dialog-box a.monaco-button, .quick-input-widget .monaco-list-row, .quick-input-widget a.monaco-button')].filter((e) => e.getBoundingClientRect().width > 0); const b = all.filter((e) => e.textContent.trim().startsWith(want)).sort((x, y) => x.getBoundingClientRect().y - y.getBoundingClientRect().y).at(${last ? -1 : 0}); if (!b) return false; const r = b.getBoundingClientRect(); return b.closest('.quick-input-widget') ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : (b.click(), true); })()`;
  if (await tryForm(ed, (p) => p.eval(expr)) === true) { await sleep(500); return true; }
  const r = await evaluate(ed, expr);
  if (!r) return false;
  if (r !== true) await click(ed, r.x, r.y);
  await sleep(500);
  return true;
}

/** Picks an option of a Radix select of the form by the start of its text. */
export async function choose(ed, selector, text) {
  await withForm(ed, (p) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: 'center' }); e.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' })); return true; })()`));
  await sleep(500);
  const ok = await withForm(ed, (p) => p.eval(`(() => { const o = [...document.querySelectorAll('[role=option]')].find((x) => x.textContent.trim().startsWith(${JSON.stringify(text)})); if (!o) return false; o.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' })); o.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' })); if (o.isConnected) o.click(); return true; })()`));
  if (!ok) throw new Error(`no option "${text}" in ${selector}`);
  await sleep(500);
}

/** In the new-profile form: a gateway created through "add gateway" comes back selected. */
async function customProvider(ed) {
  const clicked = await withForm(ed, (p) => p.eval(`(() => { const b = document.querySelector('[data-key="profile:addGateway"]'); if (!b) return false; setTimeout(() => b.click(), 30); return true; })()`));
  if (!clicked) return;
  const end = Date.now() + 15000;
  while (Date.now() < end && !await tryForm(ed, (p) => p.eval(`!!document.querySelector('[data-key="gateway:label"]')`))) await sleep(400);
  await fill(ed, "gateway", `dr5gateway${++gateways}`);
  const result = await submit(ed);
  if (!result.applied) throw new Error(`the gateway was not created from the profile form: ${JSON.stringify(result.why)}`);
  await sleep(1500);
  const chosen = await withForm(ed, (p) => p.eval(`document.querySelector('[data-key="profile:provider"]')?.textContent ?? ''`));
  ed.gatewayReturned = chosen;
  if (!chosen.includes(`dr5gateway${gateways}`)) throw new Error(`the new gateway was not selected in the profile draft (provider shows "${chosen}")`);
}
let gateways = 0;

export const tabs = (ed) => evaluate(ed, `[...document.querySelectorAll('.part.editor .tabs-container .tab')].map((t) => ({ label: t.querySelector('.label-name')?.textContent ?? '', title: t.getAttribute('aria-label') ?? '', active: t.classList.contains('active') }))`);
export async function clickTabClose(ed) {
  const at = (s) => evaluate(ed, `(() => { const e = document.querySelector('.part.editor .tab.active${s}'); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const tab = await at("");
  if (!tab) throw new Error("no active tab");
  await ed.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...tab });
  await sleep(300);
  const x = await at(' .tab-actions .action-label');
  if (!x) throw new Error("the tab has no close button");
  await click(ed, x.x, x.y);
  await sleep(900);
}
export const closeAll = async (ed) => { await command(ed, "View: Close All Editors"); await sleep(600); };

async function openControlCenter(ed, route) {
  await command(ed, "CodeMCP: Open Control Center");
  const p = await ccPage(ed);
  p.close();
  await navTo(ed, route);
}

const pressTab = (p, label) => p.eval(`(() => { const b = [...document.querySelectorAll('[role=tab]')].find((e) => e.textContent.trim().startsWith(${JSON.stringify(label)})); if (!b) return false; for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) b.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, { bubbles: true, button: 0 })); return true; })()`);

/**
 * Opens the editor of `kind` the way a user does. `resume`: true takes the offered draft, false starts a new one.
 * Returns what was asked on the way.
 */
export async function openEditor(ed, kind, { resume = false } = {}) {
  const entry = ENTRIES[kind];
  const t = (k) => words(ed.locale, k);
  if (entry.cmd) await command(ed, entry.cmd);
  else {
    await openControlCenter(ed, entry.cc);
    const cc = await ccPage(ed);
    try {
      for (const tab of entry.tab ?? []) { if (!await pressTab(cc, t(tab)) && !await pressText(cc, t(tab))) throw new Error(`no tab "${t(tab)}"`); await sleep(900); }
      for (const step of entry.press) {
        const optional = typeof step !== "string";
        const label = t(optional ? step.optional : step);
        if (!await pressText(cc, label) && !optional) throw new Error(`no "${label}" on ${entry.cc}: ${await cc.eval(`[...document.querySelectorAll('main button')].map((b) => b.textContent.trim()).filter(Boolean).join(' | ')`)}`);
        await sleep(900);
      }
    } finally { cc.close(); }
  }
  const asked = [];
  // A resume question, a choice of object (endpoint, workload, folder) or the editor itself.
  for (let i = 0; i < 40; i++) {
    const text = await dialogText(ed).catch(() => null);
    if (text) {
      asked.push(text.split("\n")[0]);
      const startNew = t("editor.shell.start_new");
      const taken = text.includes(startNew) ? await answer(ed, resume ? t("editor.shell.resume").split("{")[0] : startNew, { last: resume }) : false;
      if (!taken) await key(ed, "Enter", { code: "Enter", vk: 13 });
      await sleep(600);
      continue;
    }
    if (await tryForm(ed, (p) => p.eval("!!document.querySelector('.cm-editor form, .cm-editor-banner')"))) { if (!resume) await entry.before?.(ed); return asked; }
    await sleep(400);
  }
  throw new Error(`the ${kind} editor did not open (asked: ${asked.join(" / ") || "nothing"})`);
}

/** Types into one control as a user does (focus, select all, insert). */
export async function typeInto(ed, selector, text) {
  const found = await withForm(ed, (p) => p.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return false; e.scrollIntoView({ block: 'center' }); e.focus(); e.select?.(); return true; })()`));
  if (!found) throw new Error(`no control ${selector}`);
  // The focus was set inside the frame; the workbench must give the frame the keyboard before text is inserted.
  const r = await withForm(ed, async (p) => p.eval(`(() => { const r = document.activeElement.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`));
  const f = await webviewRect(ed);
  await click(ed, f.x + r.x, f.y + r.y);
  await key(ed, "a", { ctrl: true, code: "KeyA", vk: 65 });
  await typeText(ed, text);
  await sleep(300);
}

/** Fills every empty text control with a plausible value; `marker` is the unique word the write probe searches for. */
export async function fill(ed, kind, marker) {
  // Routing has no text to type: choosing the first offered model is its edit.
  // A kept unapplied draft is already an edit (a second click would take it back to what is saved).
  if (kind === "routing" && !(await formState(ed))?.pending) await withForm(ed, (p) => p.eval(`(() => { document.querySelector('.cm-route-add:not([aria-disabled="true"]), [data-key="routing:clear"]:not([disabled])')?.click(); return true; })()`));
  const controls = await withForm(ed, (p) => p.eval(`(() => [...document.querySelectorAll('.cm-editor form input:not([type=checkbox]):not([type=radio]):not([type=password]):not([type=hidden]), .cm-editor form textarea')].map((e, i) => { e.dataset.dr5 = i; return { i, type: e.type, field: e.closest('[data-field]')?.dataset.field ?? e.dataset.field ?? e.id, value: e.value, readOnly: e.readOnly || e.disabled }; }))()`));
  const fields = [];
  for (const c of controls) {
    const override = ENTRIES[kind].fill?.[c.field];
    // A single-object editor (named) reopens the kept draft of an earlier scenario: an old probe word is overwritten.
    if (c.readOnly || (override === undefined && ((c.value !== "" && !c.value.includes("dr5probe")) || /search|date|filter/i.test(`${c.type} ${c.field}`)))) continue;
    const value = override ?? (/url|uri|redirect|endpoint/i.test(`${c.type} ${c.field}`) ? `https://${marker}.example.invalid/v1`
      : c.type === "number" || /context|output|limit|token/i.test(c.field) ? "4096"
      : /host/i.test(c.field) ? `${marker}.example.invalid`
      : /command/i.test(c.field) ? "node" : marker);
    await typeInto(ed, `[data-dr5="${c.i}"]`, value);
    fields.push({ i: c.i, field: c.field, value });
  }
  return fields;
}

/** Applies through the button and any review, answering confirmations with their first choice. */
export async function submit(ed) {
  const heading = (await formState(ed))?.heading;
  if (!await pressKey(ed, "submit")) return { applied: false, why: await formState(ed) };
  return finish(ed, heading);
}
/** `heading` of the form that was submitted: another form on screen means this one closed and handed back to its caller. */
export async function finish(ed, heading) {
  const steps = [];
  for (let i = 0; i < 12; i++) {
    await sleep(700);
    const state = await formState(ed);
    const dialog = await dialogText(ed).catch(() => null);
    if (dialog) {
      // A secret is never typed by the harness: the key dialog of a keyless gateway is sent empty; whatever else is asked (confirm, one-time result) takes its main button.
      steps.push(dialog.split("\n")[0]);
      const keyless = words(ed.locale, "editor.profile.create_without_key");
      if (dialog.includes(keyless) && await answer(ed, keyless)) continue;
      const done = await tryForm(ed, (p) => p.eval(`(() => { const d = document.querySelector('[role=dialog],[role=alertdialog]'); if (!d) return false; const b = [...d.querySelectorAll('button')].at(-1); b?.click(); return !!b; })()`));
      if (!done) await key(ed, "Escape", { code: "Escape", vk: 27 });
      continue;
    }
    if (!state) return { applied: true, steps };
    if (heading !== undefined && !state.review && !state.conflict && state.heading !== heading && !/changed|đổi/i.test(state.heading)) return { applied: true, steps };
    if (state.review) { steps.push("review"); await pressKey(ed, "confirm"); continue; }
    if (state.conflict) return { applied: false, steps, why: "conflict" };
    if (state.banner && !state.pending) return { applied: true, steps, banner: state.banner };
    if (state.banner) return { applied: false, steps, why: state.banner };
  }
  return { applied: false, steps, why: "still busy" };
}

// ---- actual writes -------------------------------------------------------------------------------------------------------------

/** Files the editor and the gateway rewrite on their own; never evidence of an applied form. */
const NOISE = /(^|[\\/])(logs?|trace|coordination|workspaceStorage|globalStorage|History|CachedData|Cache|\.git)([\\/]|$)|\.(log|vscdb|vscdb-journal|tmp)$|(mcp-)?endpoint\.json$|-shm$/i;
function walk(dir, out) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (NOISE.test(p)) continue;
    try {
      if (e.isDirectory()) walk(p, out);
      else if (statSync(p).size < 8e6) out.set(p, readFileSync(p));
    } catch { /* replaced while read */ }
  }
  return out;
}

/**
 * What is really on disk: the gateway state, the profile's User folder and the workspace. `changes()` lists files whose bytes
 * differ from the baseline (files that changed while nothing was done are excluded); `count(marker)` counts the marker.
 */
export async function writeProbe(ed, extra = []) {
  const roots = [join(ed.work, "state"), join(ed.work, "user", "User"), ed.folder, ...(ed.config ? [ed.config] : []), ...extra];
  const snap = () => { const out = new Map(); for (const r of roots) walk(r, out); return out; };
  const hashes = (m) => new Map([...m].map(([p, b]) => [p, createHash("sha1").update(b).digest("hex")]));
  const diff = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((p) => a.get(p) !== b.get(p));
  const first = hashes(snap());
  await sleep(4000);
  let base = hashes(snap());
  const volatile = new Set(diff(first, base));
  const changes = () => diff(base, hashes(snap())).filter((p) => !volatile.has(p)).map((p) => relative(ed.work, p));
  return {
    changes,
    reset() { base = hashes(snap()); },
    volatile: [...volatile].map((p) => relative(ed.work, p)),
    count(marker) { let n = 0; const files = []; for (const [p, b] of snap()) { const c = b.toString("utf8").split(marker).length - 1; if (c) { n += c; files.push(relative(ed.work, p)); } } return { n, files }; },
  };
}

const powershell = (script) => new Promise((ok) => { let out = ""; const p = spawn("powershell", ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { stdio: ["ignore", "pipe", "ignore"] }); p.stdout.on("data", (d) => { out += d; }); p.on("exit", () => ok(out.trim())); p.on("error", () => ok("")); });
const USER32 = "Add-Type -Name U -Namespace Dr5 -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(System.IntPtr h); [DllImport(\"user32.dll\")] public static extern System.IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern void keybd_event(byte v, byte s, uint f, System.UIntPtr e);'";

/** Gives this window the OS focus (a window started from a background process never had it). False when Windows refused. */
export async function activateWindow(ed) {
  const out = await powershell([USER32, `$h = (Get-Process -Id ${ed.proc.pid}).MainWindowHandle`, "[Dr5.U]::keybd_event(0x12,0,0,[UIntPtr]::Zero); [Dr5.U]::SetForegroundWindow($h) | Out-Null; [Dr5.U]::keybd_event(0x12,0,2,[UIntPtr]::Zero)", "Start-Sleep -Milliseconds 500", "[Dr5.U]::GetForegroundWindow() -eq $h"].join("; "));
  await sleep(800);
  return out.endsWith("True");
}

/**
 * Another process takes the OS focus for a moment (the only way to raise onWindowChange): a small window of our own that
 * closes itself. Disturbs the desktop.
 */
export async function stealOsFocus() {
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    USER32,
    "$f = New-Object System.Windows.Forms.Form; $f.Text = 'DR5 focus probe'; $f.TopMost = $true",
    "$f.Add_Shown({ [Dr5.U]::keybd_event(0x12,0,0,[UIntPtr]::Zero); [Dr5.U]::SetForegroundWindow($f.Handle) | Out-Null; [Dr5.U]::keybd_event(0x12,0,2,[UIntPtr]::Zero) })",
    "$t = New-Object System.Windows.Forms.Timer; $t.Interval = 2500; $t.Add_Tick({ $f.Close() }); $t.Start()",
    "[System.Windows.Forms.Application]::Run($f)",
  ].join("; ");
  await powershell(script);
  await sleep(800);
}

// ---- report --------------------------------------------------------------------------------------------------------------------

export function report(dir, title) {
  mkdirSync(dir, { recursive: true });
  const rows = [];
  const flush = () => {
    writeFileSync(join(dir, "report.json"), JSON.stringify(rows, null, 1));
    writeFileSync(join(dir, "index.md"), [`# ${title}`, "", `${rows.filter((r) => r.status === "fail").length} failed of ${rows.length}`, "", ...rows.map((r) => `- ${r.status.toUpperCase()} ${r.name}${r.detail === undefined ? "" : ` \`${JSON.stringify(r.detail)}\``}`)].join("\n"));
  };
  const add = (status, name, detail) => { rows.push({ status, name, detail }); console.log(status.toUpperCase(), name, detail === undefined ? "" : JSON.stringify(detail)); flush(); };
  return {
    check: (name, ok, detail) => add(ok ? "pass" : "fail", name, detail),
    note: (name, detail) => add("note", name, detail),
    fail: (name, error) => add("fail", name, String(error?.message ?? error).slice(0, 600)),
    skip: (name, why) => add("skip", name, why),
    async shot(ed, name, clip) { const file = join(dir, "screens", `${name}.png`); await screenshot(ed, file, clip); add("note", `screenshot ${name}`, relative(dir, file)); },
    done() {
      // Notes, skips and screenshots prove nothing: a pass that checked nothing is not a pass.
      if (!rows.some((r) => r.status === "pass" || r.status === "fail")) add("fail", "no check ran");
      flush();
      process.exitCode = rows.some((r) => r.status === "fail") ? 1 : 0;
    },
  };
}

/** Creates the objects `kind` depends on, once per window, through their own editors. */
export async function prepare(ed, kind, seen = (ed.prepared ??= new Set())) {
  for (const need of ENTRIES[kind].needs ?? []) {
    if (seen.has(need)) continue;
    await prepare(ed, need, seen);
    await openEditor(ed, need);
    await fill(ed, need, `dr5-need-${need}`);
    const result = await submit(ed);
    if (!result.applied) throw new Error(`could not create the ${need} that ${kind} needs: ${JSON.stringify(result.why)}`);
    seen.add(need);
    await closeAll(ed);
  }
}
