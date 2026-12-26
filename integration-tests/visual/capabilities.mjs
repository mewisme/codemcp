// Screenshots of the Capabilities page in the real editor: the server states (healthy, invalid, disabled, untrusted,
// authorization required, incompatible, disabled for the session), the tools, profiles, bundles and diagnostics tabs from a fixture, and a real edit
// conflict (the file is changed while the Add dialog asks), at 640 and 1440 px, dark/light/high contrast, en and vi.
//   node integration-tests/visual/capabilities.mjs [--widths 640,1440] [--themes dark,light,hc] [--lang en,vi] [--out dir] [--vscode version]
// A second pass needs no fixture: a real stdio server walked by keyboard from untrusted to connected.
// Needs a built extension and gateway, and a downloaded test editor.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { answerModal, click, close, evaluate, key, launch, navTo, openActivity, root, runCommand, screenshot, setFixture, setTheme, setWebviewSize, sleep, vscodeExePath, webviewRect, mainText, withCC } from "./harness.mjs";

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
  await setWebviewSize(ed, 1440, HEIGHT);
  let selected = false;
  // A theme change redraws the page: a press that lands on the outgoing one is tried again.
  for (let i = 0; i < 5 && !selected; i++) {
    if (i > 0) await sleep(1000);
    selected = await withCC(ed, (p) => p.eval(`(async () => { const e = [...document.querySelectorAll("main [role=tab]")].find((x) => x.textContent.includes(${JSON.stringify(label)})); if (!e) return false; for (const type of ["mousedown", "mouseup"]) e.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 })); e.click(); await new Promise((r) => setTimeout(r, 300)); return e.getAttribute("aria-selected") === "true"; })()`));
  }
  if (!selected) throw new Error(`tab not opened: ${label}`);
}

/** Opens (or closes) the details of the server row named `alias`. */
async function row(ed, alias) {
  const found = await withCC(ed, (p) => p.eval(`(() => { const name = [...document.querySelectorAll("main *")].find((x) => x.childElementCount === 0 && x.textContent === ${JSON.stringify(alias)}); const e = name?.closest("button, [role=button], a, [data-key], li"); if (!e) return false; e.click(); return true; })()`));
  if (!found) throw new Error(`no server row: ${alias}`);
  await sleep(500);
}

/** Opens the "more actions" menu of the open server (Radix menus open on pointerdown). */
async function openMore(ed) {
  await withCC(ed, (p) => p.eval(`(() => { const e = [...document.querySelectorAll("main button[aria-haspopup=menu]")].at(-1); e?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" })); return !!e; })()`));
  await sleep(500);
}

async function shot(ed, name, lang, theme, width) {
  await setWebviewSize(ed, width, HEIGHT);
  const rect = await webviewRect(ed);
  const room = await evaluate(ed, `document.querySelector(".part.editor").getBoundingClientRect().width`);
  if (room < width) failures.push(`${lang}-${theme}/${name}: the editor area (${room}px) cuts a ${width}px page off`);
  const file = join(out, `${lang}-${theme}`, `${name}-${width}.png`);
  await screenshot(ed, file, rect ?? undefined);
  // The document scrolls sideways below the layout's minimum (layout.css): a 640px webview with a scrollbar is that case.
  // Anything wider than that, or another container that scrolls sideways, is a defect.
  const overflow = await withCC(ed, (p) => p.eval(`[...document.querySelectorAll("*")].flatMap((e) => { if (e.scrollWidth - e.clientWidth <= 1 || !/auto|scroll/.test(getComputedStyle(e).overflowX)) return []; const extra = e === document.body || e === document.documentElement ? e.scrollWidth - Math.max(e.clientWidth, 640) : e.scrollWidth - e.clientWidth; return extra > 1 ? [e.tagName + "." + String(e.className).slice(0, 60) + " +" + extra] : []; }).join("; ")`));
  if (overflow) failures.push(`${file}: horizontal overflow: ${overflow}`);
}

/** Every width of what is on screen now. */
async function shots(ed, name, lang, theme) {
  for (const width of widths) await shot(ed, name, lang, theme, width);
}

/** The dialogs of Add server, answered in the page: a choice is marked and applied, a value typed and confirmed. */
async function choose(ed, label) {
  await press(ed, "[role=dialog] label", label);
  await withCC(ed, (p) => p.eval(`(() => { const b = [...document.querySelectorAll("[role=dialog] button")]; b.at(-1).click(); return true; })()`));
  await sleep(700);
}
async function answer(ed, value) {
  await withCC(ed, (p) => p.eval(`(() => { const i = document.querySelector("[role=dialog] input"); const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(i), "value").set; set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`));
  await sleep(200);
  await withCC(ed, (p) => p.eval(`(() => { [...document.querySelectorAll("[role=dialog] button")].at(-1).click(); return true; })()`));
  await sleep(700);
}

/** Adds a server and changes `mcp.json` under the open question: the page must show the conflict, not overwrite. */
async function editConflict(ed, lang, theme) {
  const t = catalog(lang);
  const path = join(ed.folder, ".agents", "mcp.json");
  const write = (servers) => writeFileSync(path, `${JSON.stringify({ schemaVersion: 1, servers }, null, 2)}\n`);
  mkdirSync(dirname(path), { recursive: true });
  write({});
  await press(ed, "main button, header button", t["capabilities.button.add"]);
  await sleep(700);
  await choose(ed, t["capabilities.scope.project"]);
  await answer(ed, "conflict-demo");
  await choose(ed, t["capabilities.transport.stdio"]);
  await answer(ed, "node");
  await answer(ed, "server.js");
  await choose(ed, t["capabilities.auth.none"]);
  await shots(ed, "add-preview", lang, theme);
  write({ theirs: { transport: "stdio", command: "other" } });
  await press(ed, "[role=alertdialog] button", t["capabilities.write"]);
  await sleep(900);
  await shots(ed, "edit-conflict", lang, theme);
  await press(ed, "[role=alertdialog] button", t["capabilities.conflict.review"]);
  await shots(ed, "edit-conflict-review", lang, theme);
  await press(ed, "[role=alertdialog] button", JSON.parse(readFileSync(join(root, `extensions/codemcp/l10n/${lang}.json`), "utf8"))["web.control_center.dialog.cancel"]);
  if (!readFileSync(path, "utf8").includes("theirs")) failures.push(`${lang}-${theme}: the other writer's server was lost`);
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
const focused = (ed) => withCC(ed, (p) => p.eval(`(() => { const e = document.activeElement; if (!e || e === document.body) return null; const seen = (x, pseudo) => { const s = getComputedStyle(x, pseudo); return (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) || (!pseudo && s.boxShadow !== "none"); }; return { tag: e.tagName, text: (e.getAttribute("aria-label") || e.textContent || "").trim().slice(0, 60), ring: seen(e) || seen(e, "::after") || (!!e.parentElement && seen(e.parentElement)) || e.matches("input") }; })()`));

/** Tab until `match` has the focus; every stop on the way must show a focus ring. */
async function tabTo(ed, match, what) {
  for (let i = 0; i < 60; i++) {
    await key(ed, "Tab", { vk: 9 });
    await sleep(80);
    const at = await focused(ed);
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
      await setWebviewSize(ed, Math.max(...widths), HEIGHT);
      await editConflict(ed, lang, theme);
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
