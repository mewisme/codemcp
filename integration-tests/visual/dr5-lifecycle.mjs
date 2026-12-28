// DR5 lifecycle in one real window under one files.autoSave mode: what actually reaches the disk, not what the page says.
// The framework is shared by every editor, so one secret-free, prerequisite-free kind drives it (--kind, default gateway).
// usage: node integration-tests/visual/dr5-lifecycle.mjs --out <dir> --mode off|afterDelay|onFocusChange|onWindowChange
//        [--kind gateway] [--real-focus] [--only <scenario regex>] [--version 1.151.1] [--vsix <file>]
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { evaluate, key, rectOf, click, root, sleep, typeText, waitFor } from "./harness.mjs";
import { activateWindow, command, answer, arg, clickTabClose, close, closeAll, ctrlS, ctrlW, dialogText, ENTRIES, fill, finish, focusForm, formState, has, openEditor, openWindow, prepare, pressKey, report, stealOsFocus, tabs, tryForm, typeInto, withForm, words, writeProbe } from "./dr5-kit.mjs";
import { freePort, oauthSeed } from "./oauth-client.mjs";

const OUT = arg("--out");
const MODE = arg("--mode", "off");
const KIND = arg("--kind", "gateway");
if (!OUT) throw new Error("--out is required");
const only = arg("--only") ? new RegExp(arg("--only")) : undefined;
const DELAY = 400;
const log = report(OUT, `DR5 lifecycle · files.autoSave ${MODE} · ${KIND}`);

const second = mkdtempSync(join(tmpdir(), "codemcp-dr5-root-"));
cpSync(join(root, "integration-tests/fixtures/workspace"), second, { recursive: true });
// Authentication remembers its tab, so "Manage tokens" is only there on the first visit.
ENTRIES.bearer.press = [{ optional: "presentation.auth.manage_tokens" }, "presentation.tokens.create_token"];
ENTRIES.named.fill = { "cloudflare.named.teamDomain": "dr6.cloudflareaccess.com", "cloudflare.named.allowedOrigins": "https://dr6.example.invalid" };
// Routing has nothing to type, so no marker: its writes are judged by changed files and the pending state.
const TEXTLESS = KIND === "routing";
// OAuth runs (development loopback) so its client editor reaches a real review.
const port = KIND === "oauth-client" ? await freePort() : undefined;
const ed = await openWindow({ settings: { "files.autoSave": MODE, "files.autoSaveDelay": DELAY }, seed: (dirs) => { writeFileSync(join(dirs.folder, "dr5-control.txt"), "control\n"); if (port) oauthSeed(`http://127.0.0.1:${port}`, port)(dirs); } });
/** Counts content changes of `files` (relative to the window's work dir) until `stop()`. */
function watchWrites(files) {
  const read = (f) => { try { return readFileSync(resolve(ed.work, f), "utf8"); } catch { return undefined; } };
  const last = files.map(read), counts = files.map(() => 0);
  const poll = () => files.forEach((f, i) => { const now = read(f); if (now !== undefined && now !== last[i]) { counts[i]++; last[i] = now; } });
  const timer = setInterval(poll, 20);
  return { stop() { clearInterval(timer); poll(); return Object.fromEntries(files.map((f, i) => [f, counts[i]])); } };
}
let single;
const t = (k) => words(ed.locale, k);
const control = join(ed.folder, "dr5-control.txt");
const disk = () => readFileSync(control, "utf8");

const textEditorShown = "!!document.querySelector('.part.editor .monaco-editor .view-lines')";
async function showControl() {
  // Quick Open needs the workbench to own the keyboard; a busy machine can lose the first try.
  for (let attempt = 1; ; attempt++) {
    const sb = await evaluate(ed, `(() => { const r = document.querySelector('.part.statusbar')?.getBoundingClientRect(); return r ? { x: r.x + r.width * 0.62, y: r.y + r.height / 2 } : null; })()`);
    if (sb) await click(ed, sb.x, sb.y);
    await key(ed, "p", { ctrl: true, code: "KeyP", vk: 80 });
    await sleep(600);
    await typeText(ed, "dr5-control.txt");
    await sleep(700 * attempt);
    await key(ed, "Enter", { code: "Enter", vk: 13 });
    try { return await waitFor(ed, textEditorShown, 10000, "the text editor"); }
    catch (e) { if (attempt === 3) throw e; await key(ed, "Escape", { code: "Escape", vk: 27 }); }
  }
}
async function editControl(word) {
  const r = await rectOf(ed, ".part.editor .monaco-editor .view-lines");
  await click(ed, r.x + 60, r.y + 8);
  await typeText(ed, word);
  await sleep(200);
}

try {
  await prepare(ed, KIND);
  // The control: an ordinary text file must still follow the setting, or "the form wrote nothing" proves nothing.
  await showControl();
  await editControl("typed");
  await sleep(DELAY + 1500);
  const afterWait = disk().includes("typed");
  await openEditor(ed, KIND);
  await sleep(1500);
  const afterSwitch = disk().includes("typed");
  let afterWindow = afterSwitch;
  if (MODE === "onWindowChange" && has("--real-focus")) { await showControl(); const active = await activateWindow(ed); log.note("window had the OS focus before it was taken away", active); await editControl("again"); await stealOsFocus(); afterWindow = disk().includes("again"); }
  const seen = { afterWait, afterSwitch, afterWindow };
  if (MODE === "off") log.check("control text file is not auto-saved", !afterWait && !afterSwitch, seen);
  else if (MODE === "afterDelay") log.check("control text file is saved after the delay", afterWait, seen);
  else if (MODE === "onFocusChange") log.check("control text file is saved on switching editors", !afterWait && afterSwitch, seen);
  else if (has("--real-focus")) log.check("control text file is saved on window change", afterWindow, seen);
  else log.skip("control text file on window change", "needs --real-focus");
  // A dirty text file would ask before closing under "off": put it back first.
  await showControl();
  await command(ed, "File: Revert File");
  await closeAll(ed);

  const probe = await writeProbe(ed, [second]);
  log.note("files that change on their own (ignored)", probe.volatile);
  let marker = "";
  let fields = [];
  let n = 0;
  /** A new tab holding a filled, unapplied draft. */
  const dirty = async () => {
    await closeAll(ed);
    await openEditor(ed, KIND);
    marker = `dr5probe${++n}x${MODE.toLowerCase()}`;
    fields = await fill(ed, KIND, marker);
    await sleep(400);
    const state = await formState(ed);
    if (!state?.pending) throw new Error(`the filled form shows nothing pending: ${JSON.stringify(state)}`);
    probe.reset();
  };
  const untouched = async (name, extra = {}) => {
    await sleep(MODE === "afterDelay" ? DELAY + 2000 : 2000);
    // The control file is edited on purpose by one scenario and follows the setting.
    const written = probe.changes().filter((p) => !p.endsWith("dr5-control.txt"));
    const found = probe.count(marker);
    log.check(`${name}: nothing written`, written.length === 0 && found.n === 0, { written, marker: found, ...extra });
  };
  const keptAfterReopen = async (name) => {
    await openEditor(ed, KIND, { resume: true });
    const state = await formState(ed);
    log.check(`${name}: the draft comes back`, TEXTLESS ? !!state?.pending : Object.values(state?.values ?? {}).some((v) => v.includes(marker)), state);
  };
  const scenarios = {
    "idle and focus change": async () => {
      await dirty();
      await showControl();
      await editControl("focus");
      if (MODE === "onWindowChange" && has("--real-focus")) { await activateWindow(ed); await stealOsFocus(); }
      await untouched("auto save after switching editors");
      // Left dirty (auto save off), closing it would ask; put it back.
      await showControl();
      await command(ed, "File: Revert File");
    },
    "menu Save": async () => { await dirty(); await focusForm(ed); await command(ed, "File: Save"); await untouched("File: Save", { state: await formState(ed) }); },
    "Save All": async () => { await dirty(); await command(ed, "File: Save All Files"); await untouched("File: Save All", { state: await formState(ed) }); },
    "Ctrl+W keep": async () => {
      await dirty();
      await focusForm(ed);
      await ctrlW(ed);
      await sleep(900);
      const asked = await dialogText(ed);
      log.check("Ctrl+W asks what to keep", !!asked?.includes(t("editor.shell.close_keep")), asked);
      await answer(ed, t("editor.shell.close_keep"));
      await untouched("Ctrl+W then keep");
      log.check("Ctrl+W then keep closes the tab", (await formState(ed)) === undefined, await tabs(ed));
      await keptAfterReopen("Ctrl+W then keep");
    },
    "Ctrl+W discard": async () => {
      await dirty();
      await focusForm(ed);
      await ctrlW(ed);
      await sleep(900);
      await answer(ed, t("editor.shell.close_discard"));
      await untouched("Ctrl+W then discard", { tabs: await tabs(ed) });
      log.check("Ctrl+W then discard closes the tab", (await formState(ed)) === undefined, await tabs(ed));
    },
    "tab X": async () => {
      await dirty();
      await clickTabClose(ed);
      await untouched("tab X", { asked: await dialogText(ed) });
      await keptAfterReopen("tab X");
    },
    "Close All": async () => { await dirty(); await closeAll(ed); await untouched("Close All"); await keptAfterReopen("Close All"); },
    "split": async () => {
      await dirty();
      await focusForm(ed);
      await command(ed, "View: Split Editor Right");
      await sleep(1500);
      const open = await tabs(ed);
      await untouched("split", { tabs: open });
      log.check("split keeps the draft in a usable form", !!(await formState(ed))?.pending, { tabs: open.length });
    },
    "rapid edits then X": async () => {
      if (TEXTLESS) return log.skip("rapid edits then X", "no text control");
      await dirty();
      const target = fields.find((f) => f.value === marker) ?? fields[0];
      const selector = `[data-dr5="${target.i}"]`;
      for (let i = 1; i <= 20; i++) await typeInto(ed, selector, `${marker}-${i}`);
      marker = `${marker}-20`;
      await clickTabClose(ed);
      await untouched("rapid edits");
      await keptAfterReopen("rapid edits keep the last value");
    },
    "Ctrl+S applies once": async () => {
      await dirty();
      await focusForm(ed);
      await ctrlS(ed);
      await ctrlS(ed);
      await sleep(1200);
      const first = await formState(ed);
      // A review is a separate deliberate step: repeating the shortcut must not confirm it.
      if (first?.review) {
        await ctrlS(ed);
        await sleep(800);
        log.check("Ctrl+S never confirms a review", !!(await formState(ed))?.review && probe.changes().length === 0, probe.changes());
        await tryForm(ed, (p) => p.eval(`(() => { const b = document.querySelector('[data-key="editor:confirm"]'); setTimeout(() => { b.click(); b.click(); }, 30); return true; })()`));
      }
      const result = await finish(ed, first?.heading);
      await sleep(2000);
      const found = probe.count(marker);
      const written = probe.changes().filter((p) => !p.endsWith("dr5-control.txt"));
      // Positive control of the probe: an applied form must be visible on disk.
      log.check("Ctrl+S then confirm writes", result.applied && (TEXTLESS ? written.length > 0 : found.n > 0), { result, found, written });
      single = { n: found.n, files: written };
      probe.reset();
      await key(ed, "s", { ctrl: true, code: "KeyS", vk: 83 });
      await sleep(1500);
      log.check("a later Ctrl+S writes nothing more", probe.count(marker).n === found.n && probe.changes().filter((p) => !p.endsWith("dr5-control.txt")).length === 0, probe.changes());
    },
    "button double click applies once": async () => {
      await dirty();
      const watch = watchWrites(single?.files ?? []);
      let result, writes;
      try {
        await withForm(ed, (p) => p.eval(`(() => { const b = document.querySelector('[data-key="editor:submit"]'); setTimeout(() => { b.click(); b.click(); }, 30); return true; })()`));
        await sleep(900);
        if ((await formState(ed))?.review) await pressKey(ed, "confirm");
        result = await finish(ed);
        await sleep(2000);
      } finally { writes = watch.stop(); }
      const found = probe.count(marker);
      const counts = Object.values(writes);
      // Named has no object file: VS Code rewrites settings.json once per changed setting (one per marker field).
      const most = KIND === "named" ? found.n : 1;
      log.check("double click: each target file written once, one copy of the object", !!single && result.applied && counts.some((c) => c > 0) && counts.every((c) => c <= most) && found.n === single.n, { result, writes, occurrences: found.n, afterCtrlS: single?.n });
    },
    "reload window": async () => {
      await dirty();
      await command(ed, "Developer: Reload Window");
      await sleep(8000);
      // The debugger session belongs to the window, so it survives the reload; only the page is new.
      await waitFor(ed, "!!document.querySelector('.monaco-workbench .part.activitybar')", 60000);
      await sleep(6000);
      const state = await formState(ed);
      await untouched("reload", { tabs: await tabs(ed), state });
      log.check("after reload the tab says the draft is gone, or no tab is restored", state === undefined || state.gone, state);
    },
    "workspace root change": async () => {
      await dirty();
      await command(ed, "Workspaces: Add Folder to Workspace...");
      await sleep(1200);
      await key(ed, "a", { ctrl: true, code: "KeyA", vk: 65 });
      await typeText(ed, `${second}\\`);
      await sleep(1200);
      await key(ed, "Enter", { code: "Enter", vk: 13 });
      await sleep(1500);
      // Becoming multi-root restarts extensions; VS Code asks first while a form tab is open.
      const restart = await dialogText(ed);
      if (restart) { log.note("asked before adding a folder", restart); await answer(ed, "Restart Anyway"); }
      await sleep(10000);
      const added = await evaluate(ed, "document.title");
      if (!/workspace/i.test(added)) await log.shot(ed, "workspace-add").catch(() => undefined);
      log.check("a second workspace root was added", /workspace/i.test(added), added);
      await untouched("adding a workspace folder", { state: await formState(ed), title: await evaluate(ed, "document.title") });
      await dirty();
      await command(ed, "Workspaces: Remove Folder from Workspace...");
      await sleep(1000);
      await typeText(ed, second.split(/[\\/]/).at(-1));
      await sleep(700);
      await key(ed, "Enter", { code: "Enter", vk: 13 });
      await sleep(5000);
      await untouched("removing a workspace folder", { state: await formState(ed) });
    },
  };
  for (const [name, run] of Object.entries(scenarios)) {
    if (only && !only.test(name)) continue;
    try { await run(); } catch (e) { console.error(e?.stack ?? e); log.fail(name, e); await log.shot(ed, `failed-${name.replace(/\W+/g, "-")}`).catch(() => undefined); await key(ed, "Escape", { code: "Escape", vk: 27 }); }
  }
  const title = (await tabs(ed)).find((x) => x.active)?.label;
  log.note("active tab title at the end", title);
} catch (e) {
  log.fail("setup", e);
  await log.shot(ed, "failed-setup").catch(() => undefined);
} finally {
  await close(ed);
  rmSync(second, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  log.done();
}
