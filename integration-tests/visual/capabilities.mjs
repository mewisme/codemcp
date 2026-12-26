// Screenshots of the Capabilities page in the real editor: the server states (healthy, invalid, disabled, untrusted,
// authorization required, incompatible), the tools, profiles, bundles and diagnostics tabs from a fixture, and a real edit
// conflict (the file is changed while the Add dialog asks), at 640 and 1440 px, dark/light/high contrast, en and vi.
//   node integration-tests/visual/capabilities.mjs [--widths 640,1440] [--themes dark,light,hc] [--lang en,vi] [--out dir]
// Needs a built extension and gateway, and a downloaded test editor.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { close, launch, navTo, openActivity, root, runCommand, screenshot, setFixture, setTheme, setWebviewSize, sleep, vscodeExePath, webviewRect, withCC } from "./harness.mjs";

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

async function shot(ed, name, lang, theme, width) {
  await setWebviewSize(ed, width, HEIGHT);
  const rect = await webviewRect(ed);
  const file = join(out, `${lang}-${theme}`, `${name}-${width}.png`);
  await screenshot(ed, file, rect ?? undefined);
  const overflow = await withCC(ed, (p) => p.eval(`document.documentElement.scrollWidth - window.innerWidth`));
  if (overflow > 1) failures.push(`${file}: ${overflow}px horizontal overflow`);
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

async function run(lang) {
  const ed = await launch({ vscodeExe: vscodeExePath(), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1600, height: 1000, theme: themes[0], settings: { "codemcp.language": lang } });
  try {
    const t = catalog(lang);
    await sleep(4000);
    await openActivity(ed, "CodeMCP");
    await runCommand(ed, "CodeMCP: Activate Here");
    await runCommand(ed, "CodeMCP: Open Control Center");
    await setFixture(ed, fixture);
    await navTo(ed, "capabilities");
    for (const theme of themes) {
      await setTheme(ed, theme);
      await press(ed, "main [role=tab]", t["capabilities.tab.servers"]);
      for (const server of fixture.capSnapshot.servers) {
        // The row's action opens (or closes) the details; in a narrow page they unfold under the row.
        await press(ed, "main [data-key], main li, main button", server.alias).catch(() => undefined);
        await shots(ed, `server-${server.alias}`, lang, theme);
      }
      for (const tab of ["overview", "tools", "definitions", "profiles", "bundles"]) {
        await press(ed, "main [role=tab]", t[`capabilities.tab.${tab}`]);
        await shots(ed, tab, lang, theme);
      }
      await press(ed, "main [role=tab]", t["common.diagnostics"]);
      await shots(ed, "diagnostics", lang, theme);
      await press(ed, "main [role=tab]", t["capabilities.tab.servers"]);
      await editConflict(ed, lang, theme);
    }
  } finally {
    await close(ed);
  }
}

for (const lang of langs) await run(lang);
if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(`capability screenshots in ${out}`);
