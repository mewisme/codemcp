// Design Review 03 in a real VS Code window: the DR3 behaviours driven by pointer and keyboard against real gateway state (a local
// fixture provider, disposable tokens, real `execute` calls), measured layout/focus/popup checks, and screenshots at 640 and 1440
// only. Writes <out>/index.json and index.md. Run it against an integrated build (`pnpm build`), never while one is in progress.
//
// usage: node integration-tests/visual/dr3.mjs --out .local/ui-review/<stamp>-dr3 [--version 1.151.1] [--locales en,vi]
//        [--themes dark,light,hc,hcLight] [--passes flows,shots,checks,focus] [--only <surface regex>]
// Full run of everything (the default) takes several minutes per locale.
import { join } from "node:path";
import { close, launch, openActivity, root, runCommand, setFixture, setSidebarWidth, setTheme, setWebviewSize, sleep, vscodeExePath } from "./harness.mjs";
import { rich, richKernels, richPending, rtBase } from "./fixtures.mjs";
import { goto, inPage, press, section } from "./nav.mjs";
import { capture, createEvidence, HEIGHT, setPageWidth, SHOT_WIDTHS } from "./dr3-evidence.mjs";
import { SURFACES, visitSurface } from "./dr3-surfaces.mjs";
import { CONTAINMENT, SPLIT } from "./checks.mjs";
import { activityPopover, authMethods, codeMode, confirmDialog, findPage, popups, routing, tabWalk, tokens } from "./dr3-flows.mjs";
import { populateEndpoints } from "./dr3-endpoints.mjs";
import { startProvider } from "./dr3-provider.mjs";

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const OUT = arg("--out");
if (!OUT) throw new Error("--out is required");
const VERSION = arg("--version", "1.151.1");
const LOCALES = arg("--locales", "en,vi").split(",");
const THEMES = arg("--themes", "dark,light,hc,hcLight").split(",");
const PASSES = arg("--passes", "flows,shots,checks,focus").split(",");
const ONLY = arg("--only") ? new RegExp(arg("--only")) : undefined;

/** The surfaces shot again in the other locale and themes: the ones whose layout DR3 changes most. */
const KEY = new Set(["overview", "subagent", "authentication", "permissions", "plans"]);
/** Widths measured only: below the 640 floor, either side of it, of the 860 split and of the 1440 maximum. */
const BOUNDARY = [480, 639, 640, 859, 860, 1439, 1440, 1441];
/** List/detail pages: inline details under 860px of region, side by side from there. */
const SPLITS = ["permissions", "plans", "subagent"];
// Real traces come from the flow's own `execute` calls, and the endpoints and tokens from the real gateway.
const base = { ...rich, trace: undefined, runtimes: { ...rtBase, kernels: richKernels, pending: richPending } };
delete base.trace;
delete base.endpoints;

const evidence = createEvidence(OUT);
// The index keeps earlier runs of this directory: only the failures of this one decide its exit code.
const earlierFailures = evidence.index.failures.length;
const provider = await startProvider();
const wanted = (s) => !ONLY || ONLY.test(s.surface);

async function standardShots(ed, meta, { all }) {
  for (const s of SURFACES.filter((x) => wanted(x) && (all || KEY.has(x.surface)))) {
    try {
      await setWebviewSize(ed, 1440, HEIGHT);
      await visitSurface(ed, s, async (state) => {
        for (const width of SHOT_WIDTHS) await capture(ed, evidence, { ...meta, surface: s.surface, state }, width, { shoot: all || width === (meta.theme === "dark" ? 1440 : 640) });
        await setWebviewSize(ed, 1440, HEIGHT);
      });
    } catch (e) { evidence.fail(`shots ${s.surface} ${meta.locale} ${meta.theme}`, e); }
    evidence.save();
  }
}

/** Containment at the boundary widths; no images. */
async function boundaries(ed, meta) {
  for (const s of SURFACES.filter(wanted)) {
    try {
      await setWebviewSize(ed, 1440, HEIGHT);
      await goto(ed, s.route);
      if (s.select) await press(ed, "main .cc-row-hit");
      for (const width of BOUNDARY) {
        await setPageWidth(ed, width);
        await sleep(200);
        evidence.check("scroll containment", await inPage(ed, CONTAINMENT), { ...meta, surface: s.surface, width });
      }
    } catch (e) { evidence.fail(`boundaries ${s.surface}`, e); }
    evidence.save();
  }
}

/** The 860px split threshold, the selection kept across resizes, and the narrow row collapsing and reopening. */
async function splitThreshold(ed, meta) {
  for (const route of SPLITS.filter((r) => !ONLY || ONLY.test(r))) {
    try {
      await setWebviewSize(ed, 1440, HEIGHT);
      await goto(ed, route);
      // The page remembers its last section; the split of Subagent is in its first.
      if (route === "subagent") await section(ed, "runs");
      // Only the narrow layout tells whether a row was opened: a wide page shows the first one by default.
      await setPageWidth(ed, 640);
      if (!(await inPage(ed, SPLIT)).open) await press(ed, "main .cc-row-hit");
      await setWebviewSize(ed, 1440, HEIGHT);
      const wide = await inPage(ed, SPLIT);
      const at = { ...meta, surface: route };
      for (const target of [859, 860]) {
        await setPageWidth(ed, target);
        await sleep(300);
        const now = await inPage(ed, SPLIT);
        evidence.check("split threshold", now.problems, { ...at, width: target, state: `region ${now.region}` });
        evidence.check("selection kept across resize", now.open && now.selected === wide.selected ? [] : [`open ${now.open}, selected ${now.selected} (was ${wide.selected})`], { ...at, width: target });
      }
      await setPageWidth(ed, 640);
      await sleep(300);
      const now640 = await inPage(ed, SPLIT);
      evidence.check("inline details at 640", now640.problems, { ...at, width: 640 });
      // A split with a Back button shows the details instead of the list; the others collapse the open row.
      await press(ed, now640.instead ? "main [data-split-back] button" : "main .cc-row[data-selected] .cc-row-hit");
      evidence.check("open row collapses", (await inPage(ed, SPLIT)).open ? ["details still open"] : [], { ...at, width: 640 });
      await press(ed, "main .cc-row-hit");
      evidence.check("row reopens", (await inPage(ed, SPLIT)).open ? [] : ["details did not open"], { ...at, width: 640 });
    } catch (e) { evidence.fail(`split ${route}`, e); }
    evidence.save();
  }
}

async function focusPass(ed, meta) {
  for (const s of SURFACES.filter((x) => wanted(x) && (meta.theme === "dark" || KEY.has(x.surface)))) {
    try {
      await setWebviewSize(ed, 1440, HEIGHT);
      await goto(ed, s.route);
      if (s.select) await press(ed, "main .cc-row-hit");
      for (const width of SHOT_WIDTHS) {
        await setPageWidth(ed, width);
        await tabWalk(ed, evidence, { ...meta, surface: s.surface, width });
      }
      await popups(ed, evidence, { ...meta, surface: s.surface, state: "populated", width: 640 }, 640);
    } catch (e) { evidence.fail(`focus ${s.surface} ${meta.locale} ${meta.theme}`, e); }
    evidence.save();
  }
}

async function flows(ed, meta) {
  await populateEndpoints(ed, evidence, meta, provider);
  await routing(ed, evidence, meta);
  await tokens(ed, evidence, meta);
  await codeMode(ed, evidence, meta);
  await authMethods(ed, evidence, meta);
  await confirmDialog(ed, evidence, meta);
  await activityPopover(ed, evidence, meta);
  await findPage(ed, evidence, meta);
}

try {
  for (const locale of LOCALES) {
    const ed = await launch({ vscodeExe: vscodeExePath(VERSION), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1850, height: 1000, theme: "dark", settings: { "codemcp.language": locale } });
    try {
      await sleep(5000);
      await openActivity(ed, "CodeMCP");
      await setSidebarWidth(ed, 300);
      await runCommand(ed, "CodeMCP: Activate Here");
      await sleep(2500);
      await runCommand(ed, "CodeMCP: Open Control Center");
      await sleep(2500);
      // The real flows run on the real state; the fixture lists come after, for the screenshots.
      if (PASSES.includes("flows")) await flows(ed, { locale, theme: "dark" });
      else await populateEndpoints(ed, evidence, { locale, theme: "dark" }, provider);
      await setFixture(ed, base);
      for (const theme of THEMES) {
        const meta = { locale, theme };
        await setTheme(ed, theme);
        if (PASSES.includes("shots")) await standardShots(ed, meta, { all: locale === "en" && theme === "dark" });
        if (PASSES.includes("checks") && theme === "dark") { await boundaries(ed, meta); await splitThreshold(ed, meta); }
        if (PASSES.includes("focus") && (theme === "dark" || theme === "hc") && locale === "en") await focusPass(ed, meta);
      }
    } catch (e) { evidence.fail(`locale ${locale}`, e); }
    finally { await close(ed); evidence.save(); }
  }
} finally {
  await provider.close();
  evidence.save();
}
const failed = evidence.index.checks.filter((c) => !c.ok).length;
console.log(`${evidence.index.images.length} images, ${failed} failed checks, ${evidence.index.failures.length} failures, index in ${OUT}`);
if (failed || evidence.index.failures.length > earlierFailures) process.exitCode = 1;
