// DR5 second round, one vi dark window: the MCP server editor (no write before confirm, one write after, dirty source refused,
// conflict), cancelling the key dialog of a new profile, the Named scopes, the Capabilities tabs from a fixture, the trust
// question and the tab bar by keyboard.
// usage: node integration-tests/visual/dr5-round2.mjs --out <dir> [--only mcp,key,pages,trust] [--version 1.151.1]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { click, evaluate, key, navTo, rectOf, root, setFixture, setWebviewSize, clearWebviewSize, sleep, typeText, waitFor, webviewRect, withCC } from "./harness.mjs";
import { answer, arg, choose, clickTabClose, close, closeAll, command, dialogText, fill, formState, list, openEditor, openWindow, pressKey, report, tabs, tryForm, typeInto, withForm, words, writeProbe } from "./dr5-kit.mjs";

const OUT = arg("--out");
if (!OUT) throw new Error("--out is required");
const parts = list("--only", "mcp,key,pages,trust");
const log = report(OUT, "DR5 round 2 · vi dark");
const t = (k) => words("vi", k);
const fixture = JSON.parse(readFileSync(join(root, "integration-tests/visual/capabilities-fixture.json"), "utf8"));

const ed = await openWindow({ locale: "vi", width: 1900 });
const mcp = join(ed.folder, ".agents", "mcp.json");
const read = () => (existsSync(mcp) ? readFileSync(mcp, "utf8") : null);
const writeServers = (servers) => { mkdirSync(join(ed.folder, ".agents"), { recursive: true }); writeFileSync(mcp, `${JSON.stringify({ schemaVersion: 1, servers }, null, 2)}\n`); };
/** Records every distinct content the file takes while it runs. */
function watchFile() {
  const seen = [createHash("sha1").update(read() ?? "").digest("hex")];
  const timer = setInterval(() => { try { const h = createHash("sha1").update(read() ?? "").digest("hex"); if (h !== seen.at(-1)) seen.push(h); } catch { /* being replaced */ } }, 40);
  return { changes: () => seen.length - 1, stop: () => clearInterval(timer) };
}

async function shots(name, widths = [640, 1440]) {
  for (const width of widths) {
    await setWebviewSize(ed, width, 900);
    await sleep(700);
    await log.shot(ed, `${name}__vi__dark__${width}`, await webviewRect(ed));
  }
  await clearWebviewSize(ed);
}

const ccPress = async (selector, text) => {
  const ok = await withCC(ed, (p) => p.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => x.textContent.trim().startsWith(${JSON.stringify(text)}) && !x.disabled); if (!e) return false; setTimeout(() => { for (const type of ['mousedown', 'mouseup']) e.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 })); e.click(); }, 30); return true; })()`));
  if (!ok) throw new Error(`nothing to press: ${text} (${selector})`);
  await sleep(900);
};
async function capTab(name) {
  await command(ed, "CodeMCP: Open Control Center");
  await sleep(1200);
  await navTo(ed, "capabilities");
  await setWebviewSize(ed, 1440, 900);
  await ccPress("main [role=tab]", t(name === "diagnostics" ? "common.diagnostics" : `capabilities.tab.${name}`));
  await clearWebviewSize(ed);
}
async function serverRow(alias) {
  const ok = await withCC(ed, (p) => p.eval(`(() => { const n = [...document.querySelectorAll('main *')].find((x) => x.childElementCount === 0 && x.textContent === ${JSON.stringify(alias)}); const e = n?.closest('button, [role=button], a, [data-key], li'); if (!e) return false; e.click(); return true; })()`));
  if (!ok) throw new Error(`no server row ${alias}`);
  await sleep(900);
}
const banner = async () => (await formState(ed))?.banner ?? "";
const waitForm = async (predicate, ms = 15000) => { const end = Date.now() + ms; let s; while (Date.now() < end) { s = await formState(ed); if (s && predicate(s)) return s; await sleep(300); } return s; };

async function mcpPart() {
  // Add, opened from the Servers tab.
  writeServers({});
  await sleep(1500);
  await capTab("servers");
  await setWebviewSize(ed, 1440, 900);
  await ccPress("main button, header button", t("capabilities.button.add"));
  await clearWebviewSize(ed);
  await waitForm(() => true);
  log.check("mcp add: opened from the Servers tab", !!(await formState(ed)), { tabs: await tabs(ed) });
  const before = read();
  await choose(ed, '[data-field="destination"]', t("capabilities.scope.project"));
  await typeInto(ed, '[data-field="id"]', "dr5-demo");
  await typeInto(ed, '[data-field="command"]', "node");
  await sleep(600);
  await shots("editor-mcp-server");
  log.check("mcp add: typing writes nothing", read() === before, read());
  await pressKey(ed, "submit");
  const review = await waitForm((s) => s.review);
  log.check("mcp add: a review with the diff comes first", !!review?.review && (await withForm(ed, (p) => p.eval("document.querySelector('.cm-editor-diff')?.textContent ?? ''"))).includes("dr5-demo"), review);
  log.check("mcp add: nothing written at the review", read() === before, read());
  await shots("editor-mcp-server-review");
  const watch = watchFile();
  await withForm(ed, (p) => p.eval(`(() => { const b = document.querySelector('[data-key="editor:confirm"]'); setTimeout(() => { b.click(); b.click(); }, 30); return true; })()`));
  await sleep(5000);
  watch.stop();
  const written = read() ?? "";
  log.check("mcp add: confirm (clicked twice) writes the file once", watch.changes() === 1 && written.split('"dr5-demo"').length === 2, { contentChanges: watch.changes(), written });

  // Edit, opened from the server's own page, with a field the form does not show, which must survive.
  await closeAll(ed);
  writeServers({ "dr5-demo": { transport: "stdio", command: "node", args: [], timeoutMs: 45000 } });
  await sleep(2500);
  const openEdit = async () => {
    await capTab("servers");
    await setWebviewSize(ed, 1440, 900);
    if (!await withCC(ed, (p) => p.eval(`[...document.querySelectorAll('main button')].some((b) => b.textContent.trim() === ${JSON.stringify(t("capabilities.button.edit"))})`))) await serverRow("dr5-demo");
    // Edit sits in the server's "more actions" menu (Radix menus open on pointerdown).
    await withCC(ed, (p) => p.eval(`(() => { const e = [...document.querySelectorAll('main button[aria-haspopup=menu]')].at(-1); e?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' })); return !!e; })()`));
    await sleep(700);
    await ccPress("[role=menuitem]", t("capabilities.button.edit"));
    await clearWebviewSize(ed);
    const s = await waitForm((x) => Object.values(x.values).includes("node"));
    if (!s) throw new Error("the edit form did not open");
    return s;
  };
  await openEdit();
  log.check("mcp edit: opened from the server's page", true, { tabs: await tabs(ed) });
  const original = read();
  await typeInto(ed, '[data-field="command"]', "node22");
  await sleep(600);

  // Dirty source: the same file with unsaved text in an editor.
  await key(ed, "p", { ctrl: true, code: "KeyP", vk: 80 });
  await sleep(600);
  await typeText(ed, "mcp.json");
  await sleep(1200);
  await key(ed, "Enter", { code: "Enter", vk: 13 });
  await waitFor(ed, "!!document.querySelector('.part.editor .monaco-editor .view-lines')", 10000, "mcp.json as text");
  const line = await rectOf(ed, ".part.editor .monaco-editor .view-lines");
  await click(ed, line.x + 4, line.y + 8);
  await key(ed, "End", { code: "End", vk: 35 });
  await typeText(ed, " ");
  await sleep(800);
  const formTab = async () => {
    const at = await evaluate(ed, `(() => { const e = [...document.querySelectorAll('.part.editor .tab')].find((x) => x.querySelector('[class*="codicon-file"]') === null && x.textContent.includes('dr5-demo')); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + 20, y: r.y + r.height / 2 }; })()`);
    if (!at) throw new Error(`no form tab among ${JSON.stringify(await tabs(ed))}`);
    await click(ed, at.x, at.y);
    await waitForm(() => true);
    await sleep(800);
  };
  await formTab();
  await pressKey(ed, "submit");
  await sleep(2500);
  const refused = await banner();
  log.check("mcp edit: a dirty source is refused", refused.includes(t("editor.mcp.dirty").slice(0, 30)) && read() === original && !(await formState(ed))?.review, { banner: refused });
  await shots("editor-mcp-server-dirty", [1440]);
  // Put the text editor back to what is saved.
  await command(ed, "View: Quick Open Previous Recently Used Editor in Group").catch(() => undefined);
  const textTab = await evaluate(ed, `(() => { const e = [...document.querySelectorAll('.part.editor .tab')].find((x) => x.textContent.includes('mcp.json') && !x.textContent.includes('dr5-demo')); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + 20, y: r.y + r.height / 2 }; })()`);
  await click(ed, textTab.x, textTab.y);
  await sleep(500);
  await command(ed, "File: Revert File");
  await clickTabClose(ed);

  // Conflict: the file changes under the reviewed edit.
  await formTab();
  await pressKey(ed, "submit");
  if (!(await waitForm((s) => s.review))?.review) throw new Error(`no review after the revert: ${await banner()}`);
  writeServers({ "dr5-demo": { transport: "stdio", command: "theirs", args: [], timeoutMs: 45000 } });
  const theirs = read();
  await sleep(1000);
  await pressKey(ed, "confirm");
  const conflict = await waitForm((s) => s.conflict || s.banner !== "");
  await sleep(800);
  log.check("conflict: the other writer's file is kept and a comparison shown", read() === theirs && !!conflict?.conflict, { banner: conflict?.banner, conflict: conflict?.conflict, file: read() });
  await shots("editor-mcp-server-conflict");
  await pressKey(ed, "rebase");
  await sleep(1000);
  log.check("conflict: keeping mine writes nothing by itself", read() === theirs);
  await pressKey(ed, "submit");
  await waitForm((s) => s.review);
  const again = watchFile();
  await pressKey(ed, "confirm");
  await sleep(4000);
  again.stop();
  log.check("conflict: a renewed review then writes once and keeps the fields the form does not show", again.changes() === 1 && read().includes('"node22"') && read().includes("\"timeoutMs\": 45000"), { contentChanges: again.changes(), file: read() });
}

async function keyPart() {
  await closeAll(ed);
  await openEditor(ed, "gateway").catch(() => undefined);
  await closeAll(ed);
  // The built-in provider requires a key: skip the harness's custom gateway.
  const { ENTRIES } = await import("./dr5-kit.mjs");
  const before = ENTRIES.profile.before;
  ENTRIES.profile.before = undefined;
  await openEditor(ed, "profile");
  ENTRIES.profile.before = before;
  await fill(ed, "profile", "dr5cancel");
  const probe = await writeProbe(ed);
  for (const how of ["Cancel", "Escape"]) {
    probe.reset();
    await pressKey(ed, "submit");
    await sleep(1500);
    const asked = await tryForm(ed, (p) => p.eval("document.querySelector('[role=dialog] input[type=password]') ? document.querySelector('[role=dialog]').innerText : null"));
    log.check(`key dialog (${how}): asked in a masked dialog`, !!asked, asked);
    if (how === "Cancel") await withForm(ed, (p) => p.eval(`(() => { const b = [...document.querySelectorAll('[role=dialog] button')].find((x) => x.textContent.trim() === ${JSON.stringify(t("web.control_center.dialog.cancel"))}); setTimeout(() => b.click(), 30); return true; })()`));
    else await key(ed, "Escape", { code: "Escape", vk: 27 });
    await sleep(3000);
    const state = await formState(ed);
    const found = probe.count("dr5cancel");
    log.check(`key dialog (${how}) cancelled: nothing written, form kept`, probe.changes().length === 0 && found.n === 0 && !!state?.pending, { written: probe.changes(), found, dialog: await dialogText(ed) });
  }
  await clickTabClose(ed);
}

async function namedPart() {
  await closeAll(ed);
  await openEditor(ed, "named");
  const text = await withForm(ed, (p) => p.eval("[...document.querySelectorAll('.cm-editor label')].filter((l) => (l.htmlFor || '').startsWith('named-scope-') || l.querySelector('[id^=named-scope-]')).map((l) => l.textContent.trim()).join(' | ') || document.querySelector('.cm-editor').innerText.slice(-400)"));
  log.check("named: tool scopes are localized", !/(^|\| )(read|write|execute|network|control)( |$|R)/.test(text), text);
  await shots("editor-named", [1440]);
  await closeAll(ed);
}

async function pagesPart() {
  await closeAll(ed);
  await setFixture(ed, fixture);
  for (const name of ["overview", "servers", "tools", "profiles"]) {
    try {
      await capTab(name);
      if (name === "servers") await serverRow(fixture.capSnapshot.servers[0].alias);
      await shots(`page-capabilities-${name}`);
    } catch (e) { log.fail(`capabilities ${name}`, e); }
  }
  await setFixture(ed, undefined);
}

const focused = () => withCC(ed, (p) => p.eval(`(() => { const e = document.activeElement; if (!e || e === document.body) return null; const s = getComputedStyle(e), a = getComputedStyle(e, '::after'); return { tag: e.tagName, role: e.getAttribute('role'), text: e.textContent.trim().slice(0, 50), selected: e.getAttribute('aria-selected'), outline: s.outlineStyle + ' ' + s.outlineWidth + ' ' + s.outlineColor, shadow: s.boxShadow.slice(0, 60), ring: (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== 'none' || (a.outlineStyle !== 'none' && parseFloat(a.outlineWidth) > 0) }; })()`));
async function tabTo(match, what) {
  for (let i = 0; i < 60; i++) {
    await key(ed, "Tab", { vk: 9 });
    await sleep(80);
    const at = await focused();
    if (at && match(at)) return at;
  }
  throw new Error(`cannot reach ${what} with Tab`);
}
const enter = () => key(ed, "Enter", { code: "Enter", vk: 13, text: "\r" });

async function trustPart() {
  await closeAll(ed);
  writeServers({ "local-echo": { transport: "stdio", command: "node", args: [join(root, "integration-tests/fixtures/fake-mcp.cjs")] } });
  await sleep(3000);
  await command(ed, "CodeMCP: Open Control Center");
  await sleep(1500);
  await navTo(ed, "capabilities");
  await setWebviewSize(ed, 1440, 900);
  const rect = await webviewRect(ed);
  await click(ed, rect.x + 5, rect.y + rect.height - 5);
  // Tab bar: one stop, arrows move focus only, Enter selects.
  const first = await tabTo((a) => a.role === "tab", "the tab bar");
  log.check("tab bar: a visible focus ring on the focused tab", first.ring, first);
  await log.shot(ed, "tabbar-focus__vi__dark__1440", await webviewRect(ed));
  await key(ed, "ArrowRight", { code: "ArrowRight", vk: 39 });
  await sleep(400);
  const moved = await focused();
  log.check("tab bar: ArrowRight moves focus without selecting", moved?.role === "tab" && moved.text !== first.text && moved.selected === "false" && moved.ring, moved);
  await enter();
  await sleep(1500);
  const selected = await withCC(ed, (p) => p.eval(`document.querySelector('main [role=tab][aria-selected=true]')?.textContent.trim() ?? ''`));
  log.check("tab bar: Enter selects the focused tab", selected === moved?.text, { selected, focused: await focused() });
  await capTab("servers");
  await setWebviewSize(ed, 1440, 900);
  await serverRow("local-echo");
  await ccPress("main button", t("capabilities.button.trust"));
  await sleep(1500);
  for (const width of [640, 1440]) {
    await setWebviewSize(ed, width, 900);
    await sleep(700);
    const m = await withCC(ed, (p) => p.eval(`(() => { const d = document.querySelector('[role=alertdialog], [role=dialog]'); if (!d) return null; const r = d.getBoundingClientRect(); const inner = [d, ...d.querySelectorAll('*')].filter((e) => e.scrollHeight - e.clientHeight > 2 && /auto|scroll/.test(getComputedStyle(e).overflowY)); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), view: [document.documentElement.clientWidth, document.documentElement.clientHeight], scrolls: inner.map((e) => e.scrollHeight - e.clientHeight), buttons: [...d.querySelectorAll('button')].map((b) => { const x = b.getBoundingClientRect(); return { t: b.textContent.trim(), in: x.bottom <= document.documentElement.clientHeight && x.top >= 0 }; }), text: d.innerText }; })()`));
    log.check(`trust question @${width}: fits, buttons reachable, names the server`, !!m && m.top >= 0 && m.bottom <= m.view[1] + 1 && m.left >= 0 && m.right <= Math.max(m.view[0], 640) + 1 && m.text.includes("local-echo") && m.text.includes("fake-mcp.cjs"), m);
    await log.shot(ed, `trust-dialog__vi__dark__${width}`, await webviewRect(ed));
    if (m?.scrolls.length) {
      await withCC(ed, (p) => p.eval(`(() => { for (const e of document.querySelectorAll('[role=alertdialog] *, [role=alertdialog], [role=dialog] *, [role=dialog]')) if (e.scrollHeight > e.clientHeight) e.scrollTop = e.scrollHeight; return true; })()`));
      await sleep(400);
      await log.shot(ed, `trust-dialog-end__vi__dark__${width}`, await webviewRect(ed));
    }
  }
  await key(ed, "Escape", { code: "Escape", vk: 27 });
  await clearWebviewSize(ed);
}

try {
  await key(ed, "b", { ctrl: true, code: "KeyB", vk: 66 });
  const run = async (name, fn) => { try { await fn(); } catch (e) { log.fail(name, e); await log.shot(ed, `failed-${name}`).catch(() => undefined); await key(ed, "Escape", { code: "Escape", vk: 27 }); } };
  if (parts.includes("mcp")) await run("mcp", mcpPart);
  if (parts.includes("key")) await run("key", keyPart);
  if (parts.includes("key")) await run("named", namedPart);
  if (parts.includes("pages")) await run("pages", pagesPart);
  if (parts.includes("trust")) await run("trust", trustPart);
  await answer(ed, "Don't Save").catch(() => undefined);
} finally {
  await close(ed);
  log.done();
}
