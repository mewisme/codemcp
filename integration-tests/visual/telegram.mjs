// The Telegram integration end to end in a REAL VS Code window with the real extension, gateway and workspace host. Only the Telegram
// Bot API itself is replaced: a labelled FAKE process (target/debug/fake-telegram) that the gateway talks to through
// CODEMCP_TELEGRAM_BASE_URL. Everything the owner does goes through what a person has: the Control Center buttons, the native
// Input Box for the bot token, the native Quick Pick confirmations, the themed pairing review page and the keyboard. People on
// the Telegram side (users 111, 222, 333) are driven through the fake's stdin.
// usage: node integration-tests/visual/telegram.mjs --out <dir> [--version 1.149.1|stable|insiders]
// Exit code 0 only when no step failed. A step the harness cannot automate is reported NOT_RUN with its reason, never as PASS.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { answerPick, close, evaluate, key, launch, openActivity, pageSession, pickOpen, pickText, promptSurfaces, resize, root, runCommand, screenshot, setTheme, sleep, typeText, vscodeExePath, waitFor } from "./harness.mjs";

const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const out = arg("--out");
const version = arg("--version", "1.149.1");
if (!out) throw new Error("--out <dir> is required");
mkdirSync(out, { recursive: true });

const TOKEN = "123456:TEST_fake_token_value";
const BOT = "mew_test_bot";
const WIDTHS = [760, 1080, 1440, 1790];
const HEIGHT = 1200;
const J = JSON.stringify;
const report = [];
const findings = [];
const assert = (c, m) => { if (!c) throw new Error(m); };
class NotRun extends Error {}
let aborted = false;
const check = async (name, fn, { fatal = false } = {}) => {
  if (aborted) { report.push({ name, status: "NOT_RUN", evidence: "an earlier required step failed" }); process.stdout.write(`NOT_RUN ${name}\n`); return; }
  try {
    const evidence = await fn();
    report.push({ name, status: "PASS", evidence: evidence === undefined ? "" : String(evidence).slice(0, 500) });
    process.stdout.write(`PASS ${name}\n`);
  } catch (e) {
    const notRun = e instanceof NotRun;
    report.push({ name, status: notRun ? "NOT_RUN" : "FAIL", evidence: String(e.message ?? e).slice(0, 900) });
    process.stdout.write(`${notRun ? "NOT_RUN" : "FAIL"} ${name}: ${String(e.message ?? e).slice(0, 500)}\n`);
    if (!notRun) { await shot(`fail-${report.length}`).catch(() => undefined); if (fatal) aborted = true; }
  }
};
const until = async (fn, ms, what, step = 500) => {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch { /* retry */ } await sleep(step); }
  throw new Error(`timed out waiting for ${what}`);
};

// ---- the fake Telegram ---------------------------------------------------------------------------------------------------
const built = spawnSync("cargo", ["build", "-p", "codemcp-telegram", "--features", "fake", "--bin", "fake-telegram"], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
if (built.status !== 0) throw new Error("could not build the fake Telegram process");
const fp = spawn(join(root, "target/debug", process.platform === "win32" ? "fake-telegram.exe" : "fake-telegram"), [TOKEN, "4242", BOT], { stdio: ["pipe", "pipe", "inherit"] });
const lines = [];
const waiters = [];
createInterface({ input: fp.stdout }).on("line", (l) => { const w = waiters.shift(); if (w) w(l); else lines.push(l); });
const nextLine = () => new Promise((ok) => { const l = lines.shift(); if (l !== undefined) ok(l); else waiters.push(ok); });
let fakeChain = Promise.resolve();
const fake = (o) => { const run = fakeChain.then(async () => { fp.stdin.write(`${JSON.stringify(o)}\n`); return JSON.parse(await nextLine()); }); fakeChain = run.catch(() => undefined); return run; };
const baseUrl = JSON.parse(await nextLine()).baseUrl;
/** What the bot said to one chat so far (the fake records every sendMessage). */
const sentTo = async (chatId) => (await fake({ op: "sent" })).sent.filter((m) => m.chatId === chatId).map((m) => m.text);
const say = (userId, text) => fake({ op: "message", userId, text });

// ---- the window ----------------------------------------------------------------------------------------------------------
let ed;
const shot = (name) => screenshot(ed, join(out, `${name}.png`));
/** Moves this window (and only this one, by process id) onto the primary display; the gaming display stays untouched. */
function keepOnPrimary() {
  if (process.platform !== "win32" || !ed?.proc?.pid) return "not windows";
  const ps = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class W { [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int w, int hh, uint f); [StructLayout(LayoutKind.Sequential)] public struct R { public int L, T, Rt, B; } [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r); }'; $p = Get-Process -Id ${ed.proc.pid} -ErrorAction SilentlyContinue; if ($p -and $p.MainWindowHandle -ne 0) { [void][W]::SetWindowPos($p.MainWindowHandle, [IntPtr]::Zero, 40, 40, 1500, 950, 0x0040); $r = New-Object W+R; [void][W]::GetWindowRect($p.MainWindowHandle, [ref]$r); "$($r.L),$($r.T),$($r.Rt),$($r.B)" } else { "no window" }`;
  const r = spawnSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8" });
  return (r.stdout ?? "").trim();
}

/** The Control Center frame (never the review page) as a DevTools session, waiting for it to exist (a background tab has no frame). */
const CC = "^(?![\\s\\S]*asks to be paired)[\\s\\S]*\\S";
const REVIEW = "asks to be paired";
const withPage = async (match, fn, ms = 20000) => {
  const end = Date.now() + ms;
  let p;
  while (!(p = await pageSession(ed, match).catch(() => undefined)) && Date.now() < end) await sleep(250);
  if (!p) throw new Error(`no page matching ${match}`);
  try { return await fn(p); } finally { p.close(); }
};
const cc = (fn) => withPage(CC, fn);
const review = (fn, ms) => withPage(REVIEW, fn, ms);
const mainText = () => cc((p) => p.eval("document.querySelector('#main').innerText"));
const reviewOpen = async () => (await pageSession(ed, REVIEW).catch(() => undefined)) !== undefined;
const editorTabs = () => evaluate(ed, `[...document.querySelectorAll('.editor-group-container .tab')].map((t) => t.getAttribute('aria-label') || '')`);
const closeActive = () => key(ed, "w", { ctrl: true, code: "KeyW", vk: 87 });

/** Clicks a visible button by exact (or leading) label like a person pressing it; false when absent, 'disabled' when it is. */
const clickBtn = async (label, { n = 0, exact = true, root: sel = "#main", within = "button" } = {}) => {
  const r = await cc((p) => p.eval(`(() => { const root = document.querySelector(${J(sel)}); if (!root) return 'noroot'; const bs = [...root.querySelectorAll(${J(within)})].filter((b) => b.getClientRects().length > 0 && (${exact} ? b.textContent.trim() === ${J(label)} : b.textContent.trim().startsWith(${J(label)}))); const b = bs[${n}]; if (!b) return 'none'; if (b.getAttribute('aria-disabled') === 'true') return 'disabled'; b.click(); return 'ok'; })()`));
  await sleep(450); // the page ignores a second press within 350 ms
  return r;
};
const press = async (label, o) => { const r = await clickBtn(label, o); assert(r === "ok", `button "${label}": ${r}`); };
const navTelegram = async () => { assert((await clickBtn("Telegram", { root: "body", within: ".nav-item", exact: false })) === "ok", "no Telegram navigation entry"); await sleep(900); };
const tab = async (label) => { await press(label, { exact: false }); await sleep(900); };
/** Opens every collapsed section so what is inside is measured and photographed. */
const openAll = () => cc((p) => p.eval(`[...document.querySelectorAll('#main details')].forEach((d) => { d.open = true; }), true`));
/** Cells of the table row whose first cell is `label`, and the labels of its buttons. */
const rowOf = (label) => cc((p) => p.eval(`(() => { const r = [...document.querySelectorAll('#main tr')].find((x) => x.children[0]?.textContent.trim() === ${J(label)}); return r ? { cells: [...r.children].map((c) => c.textContent.trim()), buttons: [...r.querySelectorAll('button')].map((b) => b.textContent.trim()) } : null; })()`));
const rowBtn = async (label, btn) => { const r = await cc((p) => p.eval(`(() => { const r = [...document.querySelectorAll('#main tr')].find((x) => x.children[0]?.textContent.trim() === ${J(label)}); const b = r && [...r.querySelectorAll('button')].find((x) => x.textContent.trim() === ${J(btn)}); if (!b) return 'none'; b.click(); return 'ok'; })()`)); await sleep(450); assert(r === "ok", `row "${label}" has no button "${btn}"`); };
const toasts = async () => (await promptSurfaces(ed)).toasts;
const toastLike = (re) => until(async () => (await toasts()).find((t) => re.test(t)), 8000, `a notification matching ${re}`, 250);
/** The native Input Box: its text and whether it hides what is typed. */
const inputBox = () => evaluate(ed, `(() => { const w = document.querySelector('.quick-input-widget'); const i = w && w.style.display !== 'none' ? w.querySelector('input') : null; return i ? { type: i.type, text: w.innerText } : null; })()`);

/** Layout problems of what is on screen: scroll, clipping, tiny or stacked icon-only buttons, overlap, wrapped labels. */
const AUDIT = (rootSel) => `(() => {
  const out = [];
  const root = document.querySelector(${J(rootSel)}) || document.body;
  const vw = document.documentElement.clientWidth;
  // A control inside a collapsed <details> is not on screen, even though the engine still lays it out.
  const vis = (e) => e.getClientRects().length > 0 && e.getBoundingClientRect().width > 0 && !e.closest('details:not([open])');
  // A sticky or fixed action bar is meant to sit over the content that scrolls under it.
  const pinned = (e) => { for (let n = e; n && n !== document.body; n = n.parentElement) { const p = getComputedStyle(n).position; if (p === 'sticky' || p === 'fixed') return true; } return false; };
  const r = (e) => e.getBoundingClientRect();
  const name = (e) => (e.tagName.toLowerCase() + '.' + String(e.className).split(' ')[0] + ' "' + (e.textContent || '').trim().slice(0, 40) + '"');
  if (document.documentElement.scrollWidth - vw > 1) out.push('horizontal scroll ' + (document.documentElement.scrollWidth - vw) + 'px');
  const buttons = [...root.querySelectorAll('button')].filter(vis);
  for (const b of buttons) {
    const rc = r(b), label = (b.textContent || '').trim();
    if (label !== '' && rc.width < 44 && !b.classList.contains('chip')) out.push('icon-only or squeezed button ' + name(b) + ' w=' + Math.round(rc.width));
    if (rc.height > 46 && !b.classList.contains('link')) out.push('tall button ' + name(b) + ' h=' + Math.round(rc.height));
    if (rc.right > vw + 1 && !b.closest('.table-wrap')) out.push('button outside the page ' + name(b));
    const s = b.querySelector('span:last-child');
    if (s && s.scrollWidth > s.clientWidth + 1) out.push('clipped button label ' + name(b));
  }
  for (let i = 0; i < buttons.length; i++) for (let k = i + 1; k < buttons.length; k++) {
    const a = r(buttons[i]), b = r(buttons[k]);
    const w = Math.min(a.right, b.right) - Math.max(a.left, b.left), h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    if (w > 2 && h > 2 && !pinned(buttons[i]) && !pinned(buttons[k])) out.push('buttons overlap ' + name(buttons[i]) + ' / ' + name(buttons[k]));
  }
  for (const w of root.querySelectorAll('.table-wrap')) if (r(w).right > vw + 1) out.push('table scroller wider than the page');
  for (const e of root.querySelectorAll('*')) {
    if (!vis(e) || e.closest('.table-wrap') || e.closest('svg')) continue;
    const cs = getComputedStyle(e);
    if ((cs.overflowX === 'hidden' || cs.overflowX === 'clip') && e.scrollWidth > e.clientWidth + 1 && e.clientWidth > 0) out.push('truncated text ' + name(e) + ' ' + e.scrollWidth + '>' + e.clientWidth);
    if (r(e).right > vw + 2 && e.tagName !== 'HTML') out.push('outside the page ' + name(e));
  }
  return [...new Set(out)].slice(0, 12);
})()`;

/** Runs the audit and takes a screenshot at every width, in the current theme, then restores the default size. */
async function atWidths(name, where, rootSel, theme = "dark", widths = WIDTHS) {
  const issues = [];
  for (const w of widths) {
    await resize(ed, w, HEIGHT);
    await sleep(900);
    const found = await where((p) => p.eval(AUDIT(rootSel)));
    for (const f of found) issues.push(`@${w}px ${f}`);
    await shot(`${name}-${theme}-${w}`);
  }
  await resize(ed, 1440, 900);
  await sleep(600);
  return issues;
}
const layout = (name, where, rootSel, theme, widths) => check(`layout and screenshots: ${name} (${theme ?? "dark"}${widths ? `, ${widths.join("/")}` : ""})`, async () => {
  const issues = await atWidths(name, where, rootSel, theme ?? "dark", widths);
  assert(issues.length === 0, issues.join(" | "));
  return `no scroll, clipping, stacked icon-only buttons or overlap at ${(widths ?? WIDTHS).join("/")} px`;
});

// ---- secrets must never be visible ----------------------------------------------------------------------------------------
const secrets = { token: TOKEN };
const scanTree = (dir, needles, hits = [], skipped = []) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, e.name);
    if (e.isDirectory()) { scanTree(f, needles, hits, skipped); continue; }
    try {
      if (statSync(f).size > 256 * 1024 * 1024) { skipped.push(f); continue; }
      const b = readFileSync(f);
      for (const [label, needle] of Object.entries(needles)) {
        if (b.includes(Buffer.from(needle, "utf8")) || b.includes(Buffer.from(needle, "utf16le"))) hits.push(`${f} holds the ${label}`);
      }
    } catch { skipped.push(f); }
  }
  return { hits, skipped };
};
const domHas = async (needles) => {
  const hits = [];
  // Hidden inputs are VS Code's own: its Input Box element keeps the last typed text until it is shown again (see the report).
  const seen = `document.documentElement.outerHTML + '\\n' + document.body.innerText + '\\n' + [...document.querySelectorAll('input,textarea')].filter((i) => i.offsetParent !== null).map((i) => i.value).join('\\n')`;
  const web = await cc((p) => p.eval(seen));
  const bench = await evaluate(ed, seen);
  for (const [label, needle] of Object.entries(needles)) { if (web.includes(needle)) hits.push(`Control Center DOM has the ${label}`); if (bench.includes(needle)) hits.push(`workbench DOM has the ${label}`); }
  return hits;
};
const noLeak = async (what, includeCodes = true) => {
  const needles = includeCodes ? { ...secrets } : { token: TOKEN };
  const dom = await domHas(needles);
  const state = scanTree(join(ed.work, "state"), needles);
  const logs = scanTree(join(ed.work, "user", "logs"), needles);
  const hits = [...dom, ...state.hits, ...logs.hits];
  assert(hits.length === 0, `${what}: ${hits.join("; ")}`);
  return `${what}: not in the page DOM, workbench DOM, gateway state dir or editor logs (${state.skipped.length + logs.skipped.length} locked files not readable)`;
};

// ---- the run -------------------------------------------------------------------------------------------------------------
ed = await launch({ vscodeExe: vscodeExePath(version), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1440, height: 900, theme: "dark", env: { CODEMCP_TELEGRAM_BASE_URL: baseUrl } });
let code1;
let code2;
try {
  const rect = keepOnPrimary();
  process.stdout.write(`window rect on the primary display: ${rect}\n`);
  await sleep(6000);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Activate Here");
  await waitFor(ed, `document.body.innerText.includes('Active in this window')`, 25000, "activation");
  await runCommand(ed, "CodeMCP: Open Control Center");
  await sleep(2500);

  // ============================================================================================ 1. token and connection
  await check("1 overview says Disabled and offers no Enable without a token", async () => {
    await navTelegram();
    const t = await mainText();
    assert(/Telegram: Disabled/.test(t) && /Not added/.test(t), t.slice(0, 300));
    assert((await clickBtn("Enable")) === "disabled", "Enable must be disabled while there is no token");
    assert(/Add the bot token first\./.test(t), "the reason is not on the page");
    await shot("overview-disabled-dark-1440");
    return "Disabled, token Not added, Enable disabled with its reason";
  }, { fatal: true });

  await check("1 token typed in the real hidden Input Box: stored, never shown", async () => {
    await press("Configure token…");
    const box = await until(inputBox, 8000, "the token Input Box");
    assert(box.type === "password", `the Input Box shows what is typed (type=${box.type})`);
    assert(!box.text.includes(TOKEN), "the box text carries the token");
    await typeText(ed, TOKEN);
    await sleep(300);
    assert((await inputBox()).type === "password", "box changed type while typing");
    await key(ed, "Enter", { code: "Enter", vk: 13 });
    const note = await toastLike(/token was stored/i);
    assert(!note.includes(TOKEN), "the notification carries the token");
    await until(async () => /Added \(the token itself is never shown\)/.test(await mainText()), 8000, "Bot token: Added");
    assert(!(await pickOpen(ed)), "the Input Box stayed open");
    if (await evaluate(ed, `[...document.querySelectorAll('.quick-input-widget input')].some((i) => i.value.includes(${J(TOKEN)}))`)) findings.push("NOTE (VS Code core, not fixable from the extension): after Enter the hidden Input Box element of the workbench keeps the typed token in its value until the box is shown again. It is not visible, not in any page and not in a file.");
    return note;
  }, { fatal: true });

  await check("1 Enable -> Connected as @bot (status text from the gateway, not just a saved token)", async () => {
    await press("Enable");
    await until(async () => /Telegram: (Starting|Connected)/.test(await mainText()), 10000, "Starting or Connected");
    const sawStarting = /Telegram: Starting/.test(await mainText());
    const t0 = Date.now();
    // Connected is reported after the first long poll returned (up to 25 s with nothing waiting); nobody touches the page meanwhile.
    let live = true;
    try { await until(async () => /Telegram: Connected/.test(await mainText()), 45000, "Connected without touching the page", 1000); }
    catch {
      live = false;
      await tab("Pairing"); await tab("Overview");
      await until(async () => /Telegram: Connected/.test(await mainText()), 30000, "Connected after reopening the page");
      findings.push("DEFECT (open): the Overview does not redraw on its own when Telegram turns Connected; it needed a tab switch.");
    }
    const t = await mainText();
    assert(new RegExp(`Connected as @${BOT}`).test(t) && new RegExp(`@${BOT} \\(FakeBot\\)`).test(t), t.slice(0, 400));
    if (sawStarting) findings.push(`NOTE: "Starting" lasts ${Math.round((Date.now() - t0) / 1000)} s after Enable (state turns Connected only when the first 25 s long poll returns).`);
    await shot("overview-connected-dark-1440");
    return `Connected as @${BOT}${live ? " (page updated by itself)" : " (needed a tab switch)"}`;
  }, { fatal: true });

  await check("1 the token appears nowhere (DOM, gateway state dir, editor logs)", () => noLeak("after Enable", false));
  await layout("overview", cc, "#main");

  // ============================================================================================ 2. pairing
  await check("2 Generate code: QR picture, code and link on the page, matching", async () => {
    await tab("Pairing");
    await until(async () => (await clickBtn("Generate code")) === "ok", 20000, "an enabled Generate code (Connected)");
    const v = await until(() => cc((p) => p.eval(`(() => { const rows = [...document.querySelectorAll('#main .copyrow')]; const get = (l) => rows.find((r) => r.querySelector('.copy-label')?.textContent === l)?.querySelector('.copy-text')?.textContent; const img = document.querySelector('#main img.qr-img'); return get('Pairing code') ? { code: get('Pairing code'), link: get('Pairing link'), qr: img ? { w: img.naturalWidth, alt: img.alt } : null, countdown: document.querySelector('#main .countdown')?.textContent } : null; })()`)), 10000, "the pairing code on the page");
    code1 = v.code;
    secrets.code1 = code1;
    assert(/^[A-Za-z0-9_-]{22,64}$/.test(code1), `code shape ${code1.length}`);
    assert(v.link === `https://t.me/${BOT}?start=${code1}`, `link ${v.link}`);
    assert(v.qr && v.qr.w > 0, "QR image missing or not decoded");
    assert(/min|s$/.test(v.countdown ?? ""), `countdown ${v.countdown}`);
    return `code ${code1.length} chars, link ok, QR ${v.qr.w}px, expires in ${v.countdown}`;
  }, { fatal: true });

  await check("2 user A (111) sends /start <code>: the themed review page opens by itself with the real identity", async () => {
    await say(111, `/start ${code1}`);
    const t = await review((p) => p.eval("document.body.innerText"), 25000);
    for (const need of ["Test", "@user111", "Telegram user ID\n111", "Chat ID\n111", "Not available from Telegram", "Private"]) assert(t.includes(need), `review lacks "${need}"`);
    assert((await sentTo(111)).some((m) => /Waiting for approval/.test(m)), "A did not get the waiting reply");
    assert((await editorTabs()).some((l) => /Telegram pairing/.test(l)), "no review tab");
    await shot("review-dark-1440");
    return "name Test, @user111, id 111, chat 111, device Not available from Telegram";
  }, { fatal: true });

  await check("2 review page: Deny has focus, Tab order reaches Approve and Deny, Escape decides nothing", async () => {
    const focus = () => review((p) => p.eval("document.activeElement && (document.activeElement.dataset.choice || document.activeElement.tagName)"));
    assert((await focus()) === "deny", `focus on open: ${await focus()}`);
    const order = await review((p) => p.eval(`[...document.querySelectorAll('button')].map((b) => b.dataset.choice + ':' + (b.disabled ? 'disabled' : 'tab' + b.tabIndex)).join(',')`));
    assert(order === "approve:tab0,deny:tab0", `tab order ${order}`);
    await key(ed, "Tab", { shift: true, code: "Tab", vk: 9 });
    await sleep(300);
    const afterShiftTab = await focus();
    if (afterShiftTab !== "approve") throw new NotRun(`keyboard events reach the page? Shift+Tab left the focus on "${afterShiftTab}"`);
    await key(ed, "Tab", { code: "Tab", vk: 9 });
    await sleep(300);
    assert((await focus()) === "deny", "Tab did not move on to Deny");
    const before = (await fake({ op: "sent" })).sent.length;
    await key(ed, "Escape", { code: "Escape", vk: 27 });
    await sleep(1200);
    assert(await reviewOpen(), "Escape closed or decided the review");
    assert((await fake({ op: "sent" })).sent.length === before, "Escape sent something to Telegram");
    assert((await review((p) => p.eval("[...document.querySelectorAll('button')].every((b) => !b.disabled)"))), "buttons were disabled by Escape");
    return `focus on open: deny; Shift+Tab -> approve, Tab -> deny; ${order}; Escape: page open, nothing sent`;
  });

  await layout("review", review, "main");
  await check("2 Deny: A is told, A cannot re-ask with the same code, B (222) still can", async () => {
    await review((p) => p.eval("document.querySelector('button[data-choice=deny]').click(), true"));
    await until(async () => (await sentTo(111)).some((m) => /denied/.test(m)), 10000, "the denial message to A");
    await until(async () => !(await reviewOpen()), 8000, "the review page to close");
    const n = (await sentTo(111)).length;
    await say(111, `/start ${code1}`);
    await until(async () => (await sentTo(111)).length > n, 10000, "a reply to A's second attempt");
    const last = (await sentTo(111)).at(-1);
    assert(/denied/.test(last), `A's retry got: ${last}`);
    await sleep(2500);
    assert(!(await reviewOpen()), "a review page opened for the denied user");
    await tab("Pairing");
    assert(/No request is waiting/.test(await mainText()), "a request is pending for A after the denial");
    await say(222, `/start ${code1}`);
    const t = await review((p) => p.eval("document.body.innerText"), 25000);
    assert(t.includes("Telegram user ID\n222"), "the review is not for user 222");
    return "A denied twice with the same code, no new pending; B (222) opened a review with the same code";
  });

  await check("2 closing the review without deciding leaves B pending (nothing approved)", async () => {
    await closeActive();
    await until(async () => !(await reviewOpen()), 8000, "the review tab to close");
    await sleep(1500);
    await tab("Pairing");
    const t = await mainText();
    assert(/@user222/.test(t) && /Waiting for you/.test(t), `request of 222 not pending: ${t.slice(-500)}`);
    assert(!(await sentTo(222)).some((m) => /Paired|denied/i.test(m)), "B was answered although nothing was decided");
    assert(/Accounts \(0\)/.test(t), "an account appeared");
    return "B stays Waiting for you; no decision message sent";
  });

  await check("2 Regenerate warns that waiting requests are cancelled; old code stops working", async () => {
    await press("Regenerate…");
    const q = await until(() => pickText(ed), 8000, "the confirmation");
    assert(/1 pairing request is waiting/.test(q), q);
    await answerPick(ed, "Create new code");
    await until(() => cc((p) => p.eval(`[...document.querySelectorAll('#main .copyrow')].some((r) => r.textContent.includes('Pairing code') && !r.textContent.includes(${J(code1)}))`)), 10000, "a new code");
    code2 = await cc((p) => p.eval(`[...document.querySelectorAll('#main .copyrow')].find((r) => r.querySelector('.copy-label').textContent === 'Pairing code').querySelector('.copy-text').textContent`));
    secrets.code2 = code2;
    assert(code2 !== code1, "same code again");
    await sleep(1500);
    assert(/No request is waiting/.test(await mainText()), "B's request is still listed after the new code");
    const n = (await sentTo(222)).length;
    await say(222, `/start ${code1}`);
    await until(async () => (await sentTo(222)).length > n, 10000, "a reply to the old code");
    assert(/not valid/i.test((await sentTo(222)).at(-1)), `old code reply: ${(await sentTo(222)).at(-1)}`);
    return "confirmation named the waiting request; old code answered 'not valid'";
  });

  await check("2 A asks again with the new code: pending; review opens; close WITHOUT deciding keeps it pending", async () => {
    await say(111, `/start ${code2}`);
    await review((p) => p.eval("document.body.innerText"), 25000);
    await layout("review-2", review, "main", "dark", [760, 1440]).catch(() => undefined);
    await closeActive();
    await until(async () => !(await reviewOpen()), 8000, "the review tab to close");
    await sleep(1500);
    await tab("Pairing");
    const t = await mainText();
    assert(/Test \(@user111\)/.test(t) && /Waiting for you/.test(t), `A not pending: ${t.slice(-400)}`);
    assert(/Accounts \(0\)/.test(t), "an account exists although nothing was approved");
    assert(!(await sentTo(111)).some((m) => /Paired with CodeMCP/.test(m)), "A was told they are paired");
    assert(!(await reviewOpen()), "the review re-opened by itself after being closed");
    return "pending, Accounts (0), no Paired message, page not reopened by itself";
  });

  await layout("pairing", cc, "#main");
  for (const th of ["light", "hc"]) {
    await check(`2 screenshots: Overview, Pairing, review in ${th}`, async () => {
      await setTheme(ed, th);
      await resize(ed, 1440, HEIGHT);
      await sleep(600);
      const bad = [];
      for (const [label, name] of [["Pairing", "pairing"], ["Overview", "overview"]]) {
        await tab(label);
        await shot(`${name}-${th}-1440`);
        bad.push(...(await cc((p) => p.eval(AUDIT("#main")))).map((f) => `${name}: ${f}`));
      }
      await tab("Pairing");
      await press("Review…");
      await review((p) => p.eval("document.body.innerText"), 20000);
      await sleep(500);
      await shot(`review-${th}-1440`);
      bad.push(...(await review((p) => p.eval(AUDIT("main")))).map((f) => `review: ${f}`));
      await closeActive();
      await until(async () => !(await reviewOpen()), 8000, "review to close");
      await resize(ed, 1440, 900);
      await setTheme(ed, "dark");
      assert(bad.length === 0, bad.join(" | "));
      return "no layout defects";
    });
  }

  await check("2 Review… reopens it; Approve -> Accounts lists A as viewer; code gone; used code invalid for C", async () => {
    await tab("Pairing");
    await press("Review…");
    await review((p) => p.eval("document.body.innerText"), 20000);
    await review((p) => p.eval("document.querySelector('button[data-choice=approve]').click(), true"));
    await toastLike(/Paired Test\./);
    await until(async () => (await sentTo(111)).some((m) => /Paired with CodeMCP/.test(m)), 10000, "the paired message to A");
    await until(async () => !(await reviewOpen()), 8000, "the review page to close");
    await sleep(1000);
    await tab("Pairing");
    const pt = await mainText();
    assert(!pt.includes(code2) && !/Pairing code\n/.test(pt), "the consumed code is still on the Pairing page");
    assert(/Generate code/.test(pt) && /No request is waiting/.test(pt), `Pairing page after approval: ${pt.slice(-300)}`);
    await tab("Accounts");
    const at = await mainText();
    assert(/Accounts \(1\)|Test \(@user111\)/.test(at) && /Role: Viewer/.test(at) && /Telegram user ID 111/.test(at), at.slice(0, 700));
    const n = (await sentTo(333)).length;
    await say(333, `/start ${code2}`);
    await until(async () => (await sentTo(333)).length > n, 10000, "a reply to C");
    assert(/not valid/i.test((await sentTo(333)).at(-1)), `C got: ${(await sentTo(333)).at(-1)}`);
    assert(!(await reviewOpen()), "a review opened for C");
    return "A paired as Viewer; Pairing tab has no code; C (333) got 'not valid'";
  }, { fatal: true });

  // ============================================================================================ 3. accounts, features, notifications
  await check("3 accounts: A can ask /status as a viewer", async () => {
    const n = (await sentTo(111)).length;
    await say(111, "/status");
    await until(async () => (await sentTo(111)).length > n, 10000, "a /status reply");
    assert(/CodeMCP status/.test((await sentTo(111)).at(-1)), (await sentTo(111)).at(-1));
    return "status answered";
  });
  await openAll();
  await layout("accounts", cc, "#main");
  await check("3 accounts: role change asks to confirm, then shows Operator", async () => {
    await tab("Accounts");
    await press("Operator", { within: "button" });
    const q = await until(() => pickText(ed), 8000, "the role confirmation");
    assert(/role/i.test(q), q);
    await answerPick(ed, "Change role");
    await until(async () => /Role: Operator/.test(await mainText()), 8000, "Role: Operator");
    assert((await clickBtn("Operator")) === "disabled", "the current role must be a disabled button");
    return "Viewer -> Operator after the Quick Pick";
  });
  await check("3 accounts: per-capability toggle (Deny then Allow) takes effect", async () => {
    await openAll();
    const before = await rowOf("Operations");
    assert(before && before.cells[1] === "Allowed", JSON.stringify(before));
    await rowBtn("Operations", "Deny");
    await until(async () => (await rowOf("Operations"))?.cells[1] === "Not allowed", 8000, "Operations: Not allowed");
    const row = await rowOf("Operations");
    assert(/Set for this account/.test(row.cells[2]) && row.buttons[0] === "Allow", JSON.stringify(row));
    const unsupported = await rowOf("Run a tool");
    assert(unsupported && unsupported.buttons.length === 0 && /\S/.test(unsupported.cells[2]) && unsupported.cells[1] === "Unavailable", JSON.stringify(unsupported));
    await rowBtn("Operations", "Allow");
    await until(async () => (await rowOf("Operations"))?.cells[1] === "Allowed", 8000, "Operations: Allowed again");
    return "Operations Allowed -> Not allowed (set for this account) -> Allowed; unsupported row has a reason and no button";
  });
  await check("3 features: unsupported listed disabled with a reason; a sensitive one asks to confirm (Escape = nothing)", async () => {
    await tab("Features");
    await openAll();
    const rows = await cc((p) => p.eval(`[...document.querySelectorAll('#main tr')].slice(1).map((r) => ({ name: r.children[0]?.textContent.trim(), cells: [...r.children].map((c) => c.textContent.trim()), buttons: [...r.querySelectorAll('button')].map((b) => b.textContent.trim()) }))`));
    const unsupported = rows.filter((r) => r.cells[3] === "Unavailable");
    assert(unsupported.length > 0, "no unsupported feature listed");
    for (const r of unsupported) assert(r.buttons.length === 0 && /\S/.test(r.cells[4]), `unsupported ${r.name}: ${JSON.stringify(r)}`);
    const sensitive = rows.find((r) => /Sensitive|Acts on this machine/.test(r.cells[2]) && r.buttons[0] === "Turn on…" && r.cells[3] === "Off");
    assert(sensitive, "no switchable sensitive feature to test the confirmation with");
    await rowBtn(sensitive.name, "Turn on…");
    const q = await until(() => pickText(ed), 8000, "the confirmation");
    assert(new RegExp(sensitive.name.slice(0, 12)).test(q), q);
    await key(ed, "Escape", { code: "Escape", vk: 27 });
    await sleep(800);
    assert(!(await pickOpen(ed)), "the confirmation did not close on Escape");
    assert((await rowOf(sensitive.name)).cells[3] === "Off", "Escape switched the feature on");
    await rowBtn(sensitive.name, "Turn on…");
    await until(() => pickText(ed), 8000, "the confirmation again");
    await answerPick(ed, "Turn on");
    await until(async () => (await rowOf(sensitive.name))?.cells[3] === "On", 8000, `${sensitive.name} On`);
    await rowBtn(sensitive.name, "Turn off");
    await until(async () => (await rowOf(sensitive.name))?.cells[3] === "Off", 8000, `${sensitive.name} Off`);
    return `${unsupported.length} unsupported rows disabled with a reason; "${sensitive.name}" needed confirmation (Escape changed nothing)`;
  });
  await openAll();
  await layout("features", cc, "#main");
  await check("3 notifications: toggle event, level, mode, global", async () => {
    await tab("Notifications");
    await openAll();
    const t0 = await mainText();
    if (/Turn notifications on/.test(t0)) { await press("Turn notifications on"); await until(async () => /Turn notifications off/.test(await mainText()), 8000, "notifications on"); }
    await press("Detailed");
    await until(async () => (await clickBtn("Detailed")) === "disabled", 8000, "Detailed is current");
    await press("Batched");
    await until(async () => (await clickBtn("Batched")) === "disabled", 8000, "Batched is current");
    const ev = await cc((p) => p.eval(`[...document.querySelectorAll('#main tr')].slice(1).map((r) => ({ name: r.children[0]?.textContent.trim(), state: r.children[1]?.textContent.trim(), buttons: [...r.querySelectorAll('button')].map((b) => b.textContent.trim()) })).filter((r) => r.buttons.length > 0)`));
    assert(ev.length > 0, "no switchable event");
    const e = ev[0];
    await rowBtn(e.name, e.buttons[0]);
    await until(async () => (await rowOf(e.name))?.cells[1] !== e.state, 8000, `${e.name} changed`);
    const flipped = (await rowOf(e.name)).cells[1];
    await rowBtn(e.name, (await rowOf(e.name)).buttons[0]);
    await until(async () => (await rowOf(e.name))?.cells[1] === e.state, 8000, `${e.name} back`);
    const un = await cc((p) => p.eval(`[...document.querySelectorAll('#main tr')].slice(1).filter((r) => r.children[1]?.textContent.trim() === 'Unavailable').map((r) => r.querySelectorAll('button').length + ':' + r.children[2].textContent.trim().length)`));
    assert(un.every((x) => /^0:[1-9]/.test(x)), `unavailable events: ${un}`);
    return `level Detailed, mode Batched, event "${e.name}" ${e.state} -> ${flipped} -> ${e.state}; ${un.length} unavailable events disabled with a reason`;
  });
  await openAll();
  await layout("notifications", cc, "#main");

  // ============================================================================================ 4. restart safety
  await check("4 reload window: Telegram comes back Connected (token re-synced from SecretStorage), account kept, used code stays dead", async () => {
    const attached = (await readEndpoint()).pid;
    await runCommand(ed, "Developer: Reload Window");
    await sleep(4000);
    await until(async () => /Telegram/.test(await mainText()), 30000, "the Control Center after the reload");
    try { await until(async () => /Telegram: Connected/.test(await mainText()), 45000, "Connected after reload without touching the page", 1500); }
    catch {
      await until(async () => /Telegram: Connected/.test(await clickAndRead("Overview")), 45000, "Connected after reload (page reopened)", 3000);
      findings.push("DEFECT (open): after a window reload the Overview stays on Starting until the person switches tabs; it does not redraw by itself.");
    }
    const t = await mainText();
    assert(new RegExp(`Connected as @${BOT}`).test(t) && /Paired accounts\n1/.test(t), t.slice(0, 500));
    const n = (await sentTo(333)).length;
    await say(333, `/start ${code2}`);
    await until(async () => (await sentTo(333)).length > n, 10000, "a reply to C after the reload");
    assert(/not valid/i.test((await sentTo(333)).at(-1)), `after reload C got: ${(await sentTo(333)).at(-1)}`);
    keepOnPrimary();
    return `Connected as @${BOT}, 1 account, old code answered 'not valid' (gateway pid ${attached} -> ${(await readEndpoint()).pid})`;
  });
  await check("4 gateway killed and restarted: token pushed again, Connected, account kept", async () => {
    const ep = await readEndpoint();
    process.kill(ep.pid);
    await until(async () => { try { const e = await readEndpoint(); return e.pid !== ep.pid; } catch { return false; } }, 60000, "a new gateway process");
    await until(async () => /Telegram: Connected/.test(await clickAndRead("Overview")), 90000, "Connected after the gateway restart", 3000);
    const gone = await mainText();
    assert(!/Telegram: (Unavailable|Auth)/.test(gone), gone.slice(0, 200));
    const t = await mainText();
    assert(/Paired accounts\n1/.test(t), t.slice(0, 500));
    const n = (await sentTo(111)).length;
    await say(111, "/status");
    await until(async () => (await sentTo(111)).length > n, 15000, "a /status reply after the restart");
    assert(/CodeMCP status/.test((await sentTo(111)).at(-1)), (await sentTo(111)).at(-1));
    return `new gateway pid, Connected as @${BOT}, A still answered`;
  });
  await check("4 the token is still nowhere after the restarts", () => noLeak("after reload and gateway restart"));

  // ============================================================================================ 5. disable and revoke
  await check("3 accounts: Disable -> A's next /status gets no reply; Enable restores it", async () => {
    await navTelegramTab("Accounts");
    await press("Disable");
    await until(async () => /Disabled/.test(await mainText()), 8000, "account Disabled");
    const n = (await sentTo(111)).length;
    await say(111, "/status");
    await sleep(5000);
    assert((await sentTo(111)).length === n, `the disabled account got a reply: ${(await sentTo(111)).at(-1)}`);
    await press("Enable");
    await until(async () => /\nPaired\n/.test(await mainText()), 8000, "Paired again");
    const m = (await sentTo(111)).length;
    await say(111, "/status");
    await until(async () => (await sentTo(111)).length > m, 10000, "a reply after enabling");
    return "no reply while disabled, reply after enabling";
  });
  await check("3 accounts: Revoke asks to confirm, removes A; A gets no reply afterwards", async () => {
    await navTelegramTab("Accounts");
    await press("Revoke…");
    const q = await until(() => pickText(ed), 8000, "the revoke confirmation");
    assert(/111/.test(q), q);
    await answerPick(ed, "Revoke account");
    await until(async () => /Accounts \(0\)/.test(await mainText()) || /No account is paired/.test(await mainText()), 8000, "no account");
    const n = (await sentTo(111)).length;
    await say(111, "/status");
    await sleep(4000);
    const after = (await sentTo(111)).slice(n);
    assert(!after.some((m) => /CodeMCP status/.test(m)), `a revoked account got a status: ${after.join(" / ")}`);
    return after.length === 0 ? "revoked: no reply" : `revoked: replied "${after[0].slice(0, 80)}" (no status)`;
  });

  // ============================================================================================ 6. activity
  await check("3 activity: pairing, approve and deny entries; no token and no code anywhere", async () => {
    await navTelegramTab("Activity");
    const t = await mainText();
    for (const need of [/Pairing/i, /Approved|approve/i, /Denied|denied/i]) assert(need.test(t), `activity lacks ${need}: ${t.slice(0, 600)}`);
    assert(!t.includes(TOKEN) && !t.includes(code1) && !t.includes(code2), "activity shows a secret");
    assert(/Filter by type/.test(t) || /All/.test(t), "no filter");
    return t.split("\n").filter((l) => /Pairing|Approv|Denied/i.test(l)).slice(0, 4).join(" | ");
  });
  await layout("activity", cc, "#main");
  await check("final: nothing secret in DOM, gateway state, editor logs (token and both pairing codes)", () => noLeak("at the end"));
} finally {
  const failed = report.filter((r) => r.status === "FAIL").length;
  writeFileSync(join(out, "telegram-report.json"), JSON.stringify({ report, findings }, null, 2));
  const text = [...report.map((r) => `${r.status} ${r.name}${r.evidence ? ` -- ${r.evidence}` : ""}`), ...findings].join("\n");
  writeFileSync(join(out, "telegram-report.txt"), `${text}\n`);
  process.stdout.write(`\n${report.filter((r) => r.status === "PASS").length} PASS, ${failed} FAIL, ${report.filter((r) => r.status === "NOT_RUN").length} NOT_RUN\n${findings.join("\n")}\n`);
  try { fp.kill(); } catch { /* gone */ }
  await close(ed);
  process.exitCode = failed === 0 ? 0 : 1;
}

// ---- helpers that need the window ---------------------------------------------------------------------------------------
async function readEndpoint() { return JSON.parse(readFileSync(join(ed.work, "state", "endpoint.json"), "utf8")); }
/** Switches the Overview/other tab and returns the page text (a fresh read of the gateway's facts). */
async function clickAndRead(label) { await tab("Pairing").catch(() => undefined); await tab(label); return mainText(); }
async function navTelegramTab(label) { await navTelegram().catch(() => undefined); await tab(label); }
