// A long title is never lost and diagnostics keep their icons, wide and narrow, in a real VS Code window.
// usage: node integration-tests/visual/content.mjs [--out .local/ui-content] [--locale vi] [--version 1.149.1]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearWebviewSize, close, launch, navTo, openActivity, pageSession, root, runCommand, screenshot, setFixture, sleep, vscodeExePath } from "./harness.mjs";
import { setPageWidth } from "./dr3-evidence.mjs";
import { fx, runDetail, richRuns } from "./fixtures.mjs";

const arg = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const out = arg("--out", ".local/ui-content");
const locale = arg("--locale", "vi");
const version = arg("--version", "1.149.1");
mkdirSync(out, { recursive: true });
const report = [];
// The longest title a client may give a run.
const title = "Inspect the selected project and report the final verification result to Linh…";
const run = { ...richRuns.runs[3], title };
const ed = await launch({ vscodeExe: vscodeExePath(version), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1800, height: 1000, theme: "dark", settings: { "codemcp.language": locale } });
const withPage = async (fn) => {
  const page = await pageSession(ed);
  if (!page) throw new Error("Control Center not open");
  try { return await fn(page); } finally { page.close(); }
};
/** A narrow page has no menus: go there wide, then size the page. */
const navigate = async (route, width) => { await clearWebviewSize(ed); await navTo(ed, route); await setPageWidth(ed, width); await sleep(400); };
const assert = (ok, reason) => { if (!ok) throw new Error(reason); };

try {
  await sleep(5500);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Open Control Center");
  await setFixture(ed, { ...fx, subagentRuns: { runs: [run], dropped: 0 }, subagentRun: runDetail(run, "Nothing blocks the release.") });
  for (const width of [1440, 640]) {
    // The run is opened while the page is wide: a narrow one then shows it instead of the list.
    await navigate("subagent", 1440);
    await withPage((p) => p.eval(`(() => { if (!document.querySelector('main .cc-row[data-selected]')) document.querySelector('main button[data-key^="ui.subagent.run::sub-"]')?.click(); return true; })()`));
    await sleep(1200);
    await setPageWidth(ed, width);
    await sleep(400);
    const runs = await withPage((p) => p.eval(`(() => {
      const link = document.querySelector('main button[data-key^="ui.subagent.run::sub-"]');
      const heading = document.querySelector("main [data-detail] h3, main h3");
      return { list: link?.textContent, tooltip: link?.getAttribute("title"), detail: heading?.textContent,
        listWhiteSpace: link ? getComputedStyle(link).whiteSpace : null,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    })()`));
    assert(runs.list === title, "the run list lost its title");
    assert(runs.tooltip === undefined || runs.tooltip === null || runs.tooltip === title, "a tooltip, when there is one, holds the complete title");
    assert(runs.detail === title, "selected detail heading shows the title: " + JSON.stringify(runs));
    assert(runs.listWhiteSpace !== "nowrap", "the full title wraps in the list (it is never cut with an ellipsis)");
    assert(runs.overflow <= 1, "the Subagent page overflows horizontally");
    await screenshot(ed, join(out, `subagent-${width}.png`));
    report.push({ route: "subagent", width, ok: true });
    await navigate("diagnostics", width);
    const diagnostics = await withPage((p) => p.eval(`(() => {
      // Rows with a state; the actions of the page are rows without one.
      const status = [...document.querySelectorAll("main .cc-row .cc-status")];
      const icon = (e) => e.querySelector("svg, [data-icon]");
      return { rows: status.length, icons: status.filter(icon).length,
        hasSuccess: status.some((e) => /text-success/.test(e.className) && icon(e)),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    })()`));
    assert(diagnostics.rows > 0 && diagnostics.icons === diagnostics.rows, "every diagnostic state carries an icon beside its words (tone is only a third cue): " + JSON.stringify(diagnostics));
    assert(diagnostics.hasSuccess, "healthy diagnostics not marked with green success status");
    assert(diagnostics.overflow <= 1, "diagnostics page overflows horizontally");
    await screenshot(ed, join(out, `diagnostics-${width}.png`));
    report.push({ route: "diagnostics", width, ok: true });
    process.stdout.write(`PASS ${locale} ${width}: full title + icon/tone table\n`);
  }
} finally {
  writeFileSync(join(out, "content-report.json"), JSON.stringify(report, null, 2));
  await close(ed);
}
