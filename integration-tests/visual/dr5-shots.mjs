// DR5 evidence: one picture per distinct layout at 640 and 1440 (each editor filled, its review step when it has one, and
// each changed Control Center page). Vietnamese dark first; other locale/theme pairs only when asked.
// usage: node integration-tests/visual/dr5-shots.mjs --out <dir> [--locale vi] [--theme dark] [--kinds a,b] [--routes a,b]
//        [--version 1.151.1] [--vsix <file>]
import { key, navTo, setWebviewSize, clearWebviewSize, sleep, webviewRect } from "./harness.mjs";
import { command, arg, close, closeAll, fill, formState, KINDS, list, openEditor, openWindow, prepare, pressKey, report } from "./dr5-kit.mjs";

const OUT = arg("--out");
if (!OUT) throw new Error("--out is required");
const LOCALE = arg("--locale", "vi");
const THEME = arg("--theme", "dark");
const log = report(OUT, `DR5 captures · ${LOCALE} ${THEME}`);
const ed = await openWindow({ locale: LOCALE, theme: THEME, width: 1900 });

async function capture(name) {
  for (const width of [640, 1440]) {
    await setWebviewSize(ed, width, 900);
    await sleep(600);
    const clip = await webviewRect(ed);
    await log.shot(ed, `${name}__${LOCALE}__${THEME}__${width}`, clip);
  }
  await clearWebviewSize(ed);
}

try {
  await key(ed, "b", { ctrl: true, code: "KeyB", vk: 66 });
  for (const kind of list("--kinds", KINDS.join(","))) {
    try {
      await prepare(ed, kind);
      await openEditor(ed, kind);
      await fill(ed, kind, "dr5-demo");
      await capture(`editor-${kind}`);
      // The review step is its own layout. Nothing is confirmed: a kind without review would apply here, into the throw-away window.
      if (await pressKey(ed, "submit") && (await formState(ed))?.review) await capture(`editor-${kind}-review`);
    } catch (e) { log.fail(`editor ${kind}`, e); await log.shot(ed, `failed-${kind}`).catch(() => undefined); await key(ed, "Escape", { code: "Escape", vk: 27 }); }
    await closeAll(ed);
  }
  for (const route of list("--routes", "authentication,subagent,connections,settings,capabilities")) {
    try {
      await command(ed, "CodeMCP: Open Control Center");
      await sleep(1500);
      await navTo(ed, route);
      await capture(`page-${route}`);
    } catch (e) { log.fail(`page ${route}`, e); }
  }
} finally {
  await close(ed);
  log.done();
}
