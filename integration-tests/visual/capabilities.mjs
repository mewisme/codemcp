// Screenshots of the Capabilities page in the real editor: the server states (healthy, invalid, disabled, untrusted,
// authorization required, incompatible, disabled for the session), the tools, profiles, bundles and diagnostics tabs from a fixture, and the Add and
// Edit server editor tabs while `mcp.json` changes under them (preview, conflict, review, keyboard focus), at 640 and 1440 px, dark/light/high
// contrast, en and vi.
//   node integration-tests/visual/capabilities.mjs [--widths 640,1440] [--themes dark,light,hc] [--lang en,vi] [--out dir] [--vscode version]
// A second pass needs no fixture: a real stdio server walked by keyboard from untrusted to connected.
// Needs a built extension and gateway, and a downloaded test editor.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { click, close, evaluate, key, launch, navTo, openActivity, root, runCommand, screenshot, setFixture, setTheme, setWebviewSize, sleep, vscodeExePath, webviewRect, mainText, withCC, pageSession, ccPage } from "./harness.mjs";

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const widths = opt("widths", "640,1440").split(",").map(Number);
const themes = opt("themes", "dark,light,hc").split(",");
const langs = opt("lang", "en,vi").split(",");
const out = opt("out", join(root, ".local/visual-capabilities"));
const fixture = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "capabilities-fixture.json"), "utf8"));
const catalog = (lang) => JSON.parse(readFileSync(join(root, `extensions/codemcp/l10n/${lang}.json`), "utf8"));
const HEIGHT = 900;
const failures = [];

/** Presses the first element of `selector` whose text contains `text` (the whole page: dialogs are portals in the body). */
const press = async (ed, selector, text) => {
  const found = await withCC(ed, (p) => p.eval(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => x.textContent.includes(${JSON.stringify(text)})); if (!e) return false; e.click(); return true; })()`));
  if (!found) throw new Error(`nothing to press: ${text}`);
  await sleep(500);
};

/** Opens a tab of the page (narrow pages fold the tabs, so it is done wide) and checks that it is the one shown. */
async function tab(ed, label) {
  // The focusin after the synthetic press is what a real one would cause: without it Radix keeps the next Tab on the tab list.
  await setWebviewSize(ed, 1440, HEIGHT);
  let selected = false;
  // A theme change redraws the page: a press that lands on the outgoing one is tried again.
  for (let i = 0; i < 5 && !selected; i++) {
    if (i > 0) await sleep(1000);
    selected = await withCC(ed, (p) => p.eval(`(async () => { const e = [...document.querySelectorAll("main [role=tab]")].find((x) => x.textContent.includes(${JSON.stringify(label)})); if (!e) return false; for (const type of ["mousedown", "mouseup"]) e.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 })); e.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); e.click(); await new Promise((r) => setTimeout(r, 300)); return e.getAttribute("aria-selected") === "true"; })()`));
  }
  if (!selected) throw new Error(`tab not opened: ${label}`);
}

/**
 * Opens the details of the server row named `alias`. Done at the narrowest width, where the row says whether its details
 * are under it: pressing an open row would close them for the narrow screenshots.
 */
async function row(ed, alias) {
  await setWebviewSize(ed, Math.min(...widths), HEIGHT);
  const state = () => withCC(ed, (p) => p.eval(`(() => { const name = [...document.querySelectorAll("main *")].find((x) => x.childElementCount === 0 && x.textContent === ${JSON.stringify(alias)}); const e = name?.closest("button, [role=button], a, [data-key], li"); if (!e) return null; if (e.getAttribute("aria-expanded") === "true") return "open"; e.click(); return "pressed"; })()`));
  const first = await state();
  if (first === null) throw new Error(`no server row: ${alias}`);
  await sleep(500);
}

/** Opens the "more actions" menu of the open server (Radix menus open on pointerdown). */
async function openMore(ed) {
  await withCC(ed, (p) => p.eval(`(() => { const e = [...document.querySelectorAll("main button[aria-haspopup=menu]")].at(-1); e?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })); return !!e; })()`));
  await sleep(500);
}

async function shot(ed, name, lang, theme, width, page) {
  await setWebviewSize(ed, width, HEIGHT);
  const rect = await webviewRect(ed);
  const room = await evaluate(ed, `document.querySelector(".part.editor").getBoundingClientRect().width`);
  if (room < width) failures.push(`${lang}-${theme}/${name}: the editor area (${room}px) cuts a ${width}px page off`);
  const file = join(out, `${lang}-${theme}`, `${name}-${width}.png`);
  await screenshot(ed, file, rect ?? undefined);
  // The document scrolls sideways below the layout's minimum (layout.css): a 640px webview with a scrollbar is that case.
  // Anything wider than that, or another container that scrolls sideways, is a defect.
  const overflow = await page(ed, (p) => p.eval(`[...document.querySelectorAll("*")].flatMap((e) => { if (e.scrollWidth - e.clientWidth <= 1 || !/auto|scroll/.test(getComputedStyle(e).overflowX)) return []; const extra = e === document.body || e === document.documentElement ? e.scrollWidth - Math.max(e.clientWidth, 640) : e.scrollWidth - e.clientWidth; return extra > 1 ? [e.tagName + "." + String(e.className).slice(0, 60) + " +" + extra] : []; }).join("; ")`));
  if (overflow) failures.push(`${file}: horizontal overflow: ${overflow}`);
}

/** Every width of what is on screen now; `page` reaches the webview that is shown (Control Center, or an editor tab). */
async function shots(ed, name, lang, theme, page = withCC) {
  for (const width of widths) await shot(ed, name, lang, theme, width, page);
}

/** Runs `fn(page)` against the form editor tab, once it has drawn. */
async function withEditor(ed, fn) {
  for (let i = 0; i < 60; i++) {
    const p = await pageSession(ed, undefined, "!!document.querySelector('.cm-editor')").catch(() => undefined);
    if (p) { try { return await fn(p); } finally { p.close(); } }
    await sleep(250);
  }
  throw new Error("the form editor did not render");
}
async function inEditor(ed, expression, what) {
  for (let i = 0; i < 40; i++) {
    if (await withEditor(ed, (p) => p.eval(expression))) return;
    await sleep(250);
  }
  throw new Error(`editor: ${what}`);
}
/** Waits for a control of the editor, then clicks it. The wait afterwards outlasts the delay before a review may be confirmed. */
async function editorClick(ed, selector) {
  await inEditor(ed, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e || e.disabled) return false; setTimeout(() => e.click(), 30); return true; })()`, `nothing to press: ${selector}`);
  await sleep(900);
}
async function fillField(ed, field, value) {
  await inEditor(ed, `(() => { const i = document.querySelector('input[data-field="${field}"]'); if (!i) return false; Object.getOwnPropertyDescriptor(Object.getPrototypeOf(i), "value").set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`, `no field ${field}`);
  await sleep(300);
}
/** Waits for the editor to show what `selector` marks: a review has a confirm button, a conflict a rebase button. */
const editorShows = (ed, selector) => inEditor(ed, `!!document.querySelector(${JSON.stringify(selector)})`, `never showed ${selector}`);
const REVIEW = '[data-key="editor:confirm"]';
const CONFLICT = '[data-key="editor:rebase"]';

/** The editor's tab in the workbench, with the page under it: the tab's title and its dirty mark are VS Code's own. */
async function editorTab(ed, name, lang, theme) {
  await setWebviewSize(ed, Math.max(...widths), HEIGHT);
  const clip = await evaluate(ed, `(() => { const r = document.querySelector(".part.editor").getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
  await screenshot(ed, join(out, `${lang}-${theme}`, `${name}.png`), clip);
}

/** Tab through the editor: every stop shows a focus ring, and the main button can be reached. */
async function editorKeyboard(ed, lang, theme) {
  await setWebviewSize(ed, 1440, HEIGHT);
  const rect = await webviewRect(ed);
  await click(ed, rect.x + 5, rect.y + 5);
  await tabTo(ed, (at) => at.tag === "INPUT", "a text field of the editor", withEditor);
  await shots(ed, "editor-focus-field", lang, theme, withEditor);
  await setWebviewSize(ed, 1440, HEIGHT);
  await tabTo(ed, (at) => at.key === "editor:submit", "the editor's main button", withEditor);
  await shots(ed, "editor-focus-submit", lang, theme, withEditor);
}

/** The Control Center's tab bar, reached and walked by keyboard at each width (a resize swaps tabs for the picker, so focus is taken anew). */
async function tabBarKeyboard(ed, lang, theme) {
  for (const width of widths) {
    await setWebviewSize(ed, width, HEIGHT);
    const rect = await webviewRect(ed);
    await click(ed, rect.x + 5, rect.y + rect.height - 20);
    const first = await tabTo(ed, (at) => at.role === "tab" || at.key?.startsWith("tabs:"), "the tab bar");
    if (first.role === "tab") {
      await key(ed, "ArrowRight", { code: "ArrowRight", vk: 39 });
      await sleep(300);
      const at = await focused(ed);
      if (at?.role !== "tab" || at.text === first.text || !at.ring) failures.push(`${lang}-${theme}-${width}: arrow keys do not move a visible focus in the tab bar (${JSON.stringify(at)})`);
    }
    // Not `shot`: resizing lets the frame take its natural width for a moment, which swaps picker and tabs and drops the focus.
    await screenshot(ed, join(out, `${lang}-${theme}`, `tab-bar-focus-${width}.png`), await webviewRect(ed));
  }
}

/**
 * The Add and Edit editor tabs while `mcp.json` changes under them: adding must ask about the file as it now is, editing
 * must show the conflict, and neither may lose what the other writer put there.
 */
async function editorConflict(ed, lang, theme) {
  const t = catalog(lang);
  const path = join(ed.folder, ".agents", "mcp.json");
  const theirs = { transport: "stdio", command: "other" };
  const healthy = { transport: "streamableHttp", url: "https://healthy.example.com/mcp" };
  const write = (servers) => writeFileSync(path, `${JSON.stringify({ schemaVersion: 1, servers }, null, 2)}\n`);
  const servers = () => JSON.parse(readFileSync(path, "utf8")).servers;
  mkdirSync(dirname(path), { recursive: true });

  write({});
  await setWebviewSize(ed, Math.max(...widths), HEIGHT);
  await press(ed, "main button, header button", t["capabilities.button.add"]);
  await withEditor(ed, (p) => p.eval(`(() => { document.querySelector('[data-field="destination"]').dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })); return true; })()`));
  await inEditor(ed, `(() => { const o = [...document.querySelectorAll("[role=option]")].find((x) => x.textContent.trim().startsWith(${JSON.stringify(t["capabilities.scope.project"])})); if (!o) return false; for (const type of ["pointerdown", "pointerup"]) o.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerType: "mouse" })); if (o.isConnected) o.click(); return true; })()`, "no project destination");
  await sleep(500);
  await fillField(ed, "id", "conflict-demo");
  await fillField(ed, "command", "node");
  await editorClick(ed, 'button[data-field="args"]');
  await fillField(ed, "args", "server.js");
  await editorTab(ed, "add-tab", lang, theme);
  await shots(ed, "add-editor", lang, theme, withEditor);
  await editorKeyboard(ed, lang, theme);
  await editorClick(ed, '[data-key="editor:submit"]');
  await editorShows(ed, REVIEW);
  await shots(ed, "add-preview", lang, theme, withEditor);
  write({ theirs });
  await sleep(1500);
  // The page may already have left the stale review; either way the next review must be of the file as it is now.
  if (!(await withEditor(ed, (p) => p.eval(`!!document.querySelector('${REVIEW}')`)))) await editorClick(ed, '[data-key="editor:submit"]');
  else await editorClick(ed, REVIEW);
  await editorShows(ed, REVIEW);
  if (!(await withEditor(ed, (p) => p.eval(`document.querySelector(".cm-editor-diff")?.textContent.includes('"other"') ?? false`)))) failures.push(`${lang}-${theme}: the second add review does not show the other writer's server`);
  if (servers()["conflict-demo"] || !servers().theirs) failures.push(`${lang}-${theme}: adding wrote over a file that changed after its review`);
  await shots(ed, "add-conflict-review", lang, theme, withEditor);
  await editorClick(ed, '[data-key="editor:back"]');
  await editorClick(ed, '[data-key="editor:discard"]');

  write({ healthy });
  await sleep(1500);
  await tab(ed, t["capabilities.tab.servers"]);
  await row(ed, "healthy");
  await openMore(ed);
  await press(ed, "[role=menuitem]", t["capabilities.button.edit"]);
  await fillField(ed, "url", "https://mine.example.com/mcp");
  await editorTab(ed, "edit-tab", lang, theme);
  await shots(ed, "edit-editor", lang, theme, withEditor);
  write({ healthy: { ...healthy, url: "https://changed.example.com/mcp" }, theirs });
  await sleep(1500);
  await editorClick(ed, '[data-key="editor:submit"]');
  await editorShows(ed, CONFLICT);
  await shots(ed, "edit-conflict", lang, theme, withEditor);
  await editorClick(ed, CONFLICT);
  await editorClick(ed, '[data-key="editor:submit"]');
  await editorShows(ed, REVIEW);
  await shots(ed, "edit-conflict-review", lang, theme, withEditor);
  await editorClick(ed, REVIEW);
  (await ccPage(ed)).close();
  if (servers().healthy?.url !== "https://mine.example.com/mcp" || !servers().theirs) failures.push(`${lang}-${theme}: the reviewed edit did not keep both changes: ${JSON.stringify(servers())}`);
}

/** The window every pass runs in. The side bars are closed so that a 1440 px page fits in the editor area. */
async function open(lang) {
  const ed = await launch({ vscodeExe: vscodeExePath(opt("vscode", undefined)), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1920, height: 1000, theme: themes[0], settings: { "codemcp.language": lang, "workbench.secondarySideBar.defaultVisibility": "hidden" } });
  await sleep(4000);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Activate Here");
  await runCommand(ed, "CodeMCP: Open Control Center");
  return ed;
}

/** What has the keyboard focus in the page, and whether it shows. */
const focused = (ed, page = withCC) => page(ed, (p) => p.eval(`(() => { const e = document.activeElement; if (!e || e === document.body) return null; const seen = (x, pseudo) => { const s = getComputedStyle(x, pseudo); return (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) || (!pseudo && s.boxShadow !== "none"); }; return { tag: e.tagName, role: e.getAttribute("role"), key: e.getAttribute("data-key"), text: (e.getAttribute("aria-label") || e.textContent || "").trim().slice(0, 60), ring: seen(e) || seen(e, "::after") || (!!e.parentElement && seen(e.parentElement)) || e.matches("input") }; })()`));

/** Tab until `match` has the focus; every stop on the way must show a focus ring. */
async function tabTo(ed, match, what, page = withCC) {
  for (let i = 0; i < 60; i++) {
    await key(ed, "Tab", { vk: 9 });
    await sleep(80);
    const at = await focused(ed, page);
    if (!at) continue;
    if (!at.ring) failures.push(`keyboard: no visible focus on ${at.tag} "${at.text}"`);
    if (match(at)) return at;
  }
  throw new Error(`keyboard: cannot reach ${what}`);
}
const press_ = (ed) => key(ed, "Enter", { code: "Enter", vk: 13, text: "\r" });
const dialogText = (ed) => withCC(ed, (p) => p.eval(`document.querySelector("[role=alertdialog], [role=dialog]")?.innerText ?? ""`));

/** A real stdio server, no fixture: untrusted, trusted by keyboard, connected with its tool, off for the session and on again. */
async function live(lang) {
  const t = catalog(lang);
  const ed = await open(lang);
  const theme = "live";
  try {
    const path = join(ed.folder, ".agents", "mcp.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, servers: { "local-echo": { transport: "stdio", command: "node", args: [join(root, "integration-tests/fixtures/fake-mcp.cjs")] } } }, null, 2));
    await navTo(ed, "capabilities");
    await tab(ed, t["capabilities.tab.servers"]);
    await sleep(2000);
    await setWebviewSize(ed, 1440, HEIGHT);
    const rect = await webviewRect(ed);
    await click(ed, rect.x + 5, rect.y + rect.height - 5);
    await tabTo(ed, (at) => at.text.includes("local-echo"), "the server row");
    await press_(ed);
    await sleep(800);
    await shots(ed, "untrusted", lang, theme);
    await setWebviewSize(ed, 1440, HEIGHT);
    await tabTo(ed, (at) => at.text === t["capabilities.button.trust"], "Review and trust");
    await press_(ed);
    await sleep(1500);
    if (!(await dialogText(ed)).includes("local-echo")) failures.push(`${lang}: the trust question did not open in the page`);
    await shots(ed, "trust-dialog", lang, theme);
    await setWebviewSize(ed, 1440, HEIGHT);
    await key(ed, "Escape", { code: "Escape", vk: 27 });
    await sleep(800);
    const back = await focused(ed);
    if ((await dialogText(ed)) !== "" || back?.text !== t["capabilities.button.trust"]) failures.push(`${lang}: Escape did not close the trust question and return the focus (${JSON.stringify(back)})`);
    // This test's own server in its own throwaway window: the question is the one under test, not an approval page.
    await press_(ed);
    await sleep(1500);
    await tabTo(ed, (at) => at.text === t["capabilities.trust.confirm"], "the trust button");
    await press_(ed);
    for (let i = 0; i < 40 && !(await mainText(ed)).includes(t["common.ready"]); i++) await sleep(500);
    if (!(await mainText(ed)).includes(t["common.ready"])) failures.push(`${lang}: the trusted server never became ready`);
    await shots(ed, "connected", lang, theme);
    await tab(ed, t["capabilities.tab.tools"]);
    await sleep(1500);
    await withCC(ed, (p) => p.eval(`(() => { const i = document.querySelector("main input"); const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(i), "value").set; set.call(i, "echo"); i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`));
    await sleep(1500);
    if (!(await mainText(ed)).includes("mcp__local-echo_echo")) failures.push(`${lang}: the server's tool is not listed`);
    await shots(ed, "connected-tools", lang, theme);
    await tab(ed, t["capabilities.tab.servers"]);
    if (!(await mainText(ed)).includes(t["capabilities.button.disconnect"])) await row(ed, "local-echo");
    await openMore(ed);
    await press(ed, "[role=menuitem]", t["capabilities.button.session_disable"]);
    await press(ed, "[role=alertdialog] button", t["capabilities.session.disable_confirm"]);
    await sleep(2000);
    await shots(ed, "session-disabled", lang, theme);
    await setWebviewSize(ed, 1440, HEIGHT);
    await press(ed, "main button", t["capabilities.button.session_enable"]);
    await press(ed, "[role=alertdialog] button", t["capabilities.session.enable_confirm"]);
    for (let i = 0; i < 40 && !(await mainText(ed)).includes(t["common.ready"]); i++) await sleep(500);
    if (!(await mainText(ed)).includes(t["common.ready"])) failures.push(`${lang}: the server was not enabled again`);
    await shots(ed, "session-enabled", lang, theme);
  } finally {
    await close(ed);
  }
}

async function run(lang) {
  const ed = await open(lang);
  try {
    const t = catalog(lang);
    await setFixture(ed, fixture);
    await navTo(ed, "capabilities");
    for (const theme of themes) {
      await setTheme(ed, theme);
      await tab(ed, t["capabilities.tab.servers"]);
      for (const server of fixture.capSnapshot.servers) {
        await tab(ed, t["capabilities.tab.servers"]);
        await row(ed, server.alias);
        await shots(ed, `server-${server.alias}`, lang, theme);
      }
      for (const name of ["overview", "tools", "definitions", "profiles", "bundles"]) {
        await tab(ed, t[`capabilities.tab.${name}`]);
        await shots(ed, name, lang, theme);
      }
      await tab(ed, t["common.diagnostics"]);
      await shots(ed, "diagnostics", lang, theme);
      await tab(ed, t["capabilities.tab.servers"]);
      await tabBarKeyboard(ed, lang, theme);
      await tab(ed, t["capabilities.tab.servers"]);
      await editorConflict(ed, lang, theme);
    }
  } finally {
    await close(ed);
  }
}

for (const lang of langs) {
  if (!args.includes("--live-only")) await run(lang);
  await live(lang);
}
if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(`capability screenshots in ${out}`);
