// Forms and action groups of the Control Center at exact webview widths in a real VS Code window: every form fills the content
// column, its footer (Save, Cancel) comes last and stays in view, choices and field actions stay inside their field, and the shared
// measurements of audit.mjs find no clipping, overlap, sideways scroll or wrapped button label. (responsive.mjs covers every route
// plus themes, languages and zoom; this script is the focused form check.)
// The second part draws the three sections of the Subagent page at page widths 640, 860 and 1440, dark and light, in the states a
// person must be able to tell apart: no endpoint, unreadable settings, and runs in every state. The states are presentation
// fixtures (development builds only): no run is started and no provider is called.
// usage: node integration-tests/visual/layout.mjs --out .local/ui-layout [--parts forms,subagent] [--widths 1440,760,640]
//        [--subagent-widths 640,860,1440] [--themes dark,light] [--locale en] [--version 1.149.1]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditExpression } from "./audit.mjs";
import { CONTAINMENT, GEOMETRY, SPLIT } from "./checks.mjs";
import { setPageWidth } from "./dr3-evidence.mjs";
import { words } from "./dr5-kit.mjs";
import { noEndpoints, richEndpoints, richGatewayApprovals, richRuns, richSubagent, runDetail, subagentStatus } from "./fixtures.mjs";
import { clearWebviewSize, close, launch, navTo, pageSession, root, runCommand, screenshot, setFixture, setTheme, setWebviewSize, sleep, vscodeExePath, webviewRect } from "./harness.mjs";
import { section } from "./nav.mjs";

const arg = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
const out = arg("--out", ".local/ui-layout");
const widths = arg("--widths", "1440,760,640").split(",").map(Number);
const locale = arg("--locale", "en");
const version = arg("--version", "1.149.1");
const parts = arg("--parts", "forms,subagent").split(",");
const subagentWidths = arg("--subagent-widths", "640,860,1440").split(",").map(Number);
const themes = arg("--themes", "dark,light").split(",");
mkdirSync(out, { recursive: true });
const report = [];
const assert = (test, reason) => { if (!test) throw new Error(reason); };
const now = Date.now();
const runtimeFixture = {
  platform: "win32-x64", remote: null, trusted: true, activation: true,
  settings: { autoDownload: true, updateCheckIntervalHours: 24, bun: { enabled: true, channel: "latest", tag: "" }, python: { enabled: true, customInterpreter: false }, problems: [] },
  assets: [{ id: "bun", state: "ready", channel: "latest", target: "windows-x64", active: { tag: "bun-v1.0.0", version: "1.0.0", size: 98000000, installedAt: now - 3600000 }, installedCount: 1, can: { retry: "alreadyReady", reinstall: null, cleanup: null } }],
  runtimes: [{ runtime: "python", state: "ready", version: "3.12.4", source: "system", venv: false }, { runtime: "bun", state: "ready", version: "1.0.0" }],
  kernels: [], pending: [],
};

const ed = await launch({ vscodeExe: vscodeExePath(version), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1850, height: 1000, theme: "dark", settings: { "codemcp.language": locale } });
const withPage = async (fn) => {
  const p = await pageSession(ed);
  assert(p !== undefined, "Control Center Webview unavailable");
  try { return await fn(p); } finally { p.close(); }
};
const ROUTES = ["settings", "connections", "browser", "runtimes"];
const forms = () => withPage((p) => p.eval(`(() => {
  const m = document.querySelector("main");
  const mr = m.getBoundingClientRect();
  const cs = getComputedStyle(m);
  const avail = mr.width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  return [...document.querySelectorAll("[data-form]")].map((f) => {
    const r = f.getBoundingClientRect();
    const footer = [...f.querySelectorAll('[data-key^="save:"], [data-key^="save-some:"], [data-key^="cancel:"]')].map((b) => b.getBoundingClientRect());
    const fields = [...f.querySelectorAll("[data-field]")].map((e) => { const b = e.getBoundingClientRect(); return { id: e.dataset.field, left: b.left, right: b.right }; });
    return { id: f.dataset.form, width: r.width, left: r.left, right: r.right, avail, footerBottom: Math.max(0, ...footer.map((b) => b.bottom)), fieldsOutside: fields.filter((x) => x.left < r.left - 1 || x.right > r.right + 1).map((x) => x.id) };
  });
})()`));

// ---- the Subagent page ---------------------------------------------------------------------------------------------------------

const t = (key) => words(locale, `presentation.subagent_page.${key}`);
/** A banner draws each sentence of its text as its own point. */
const sentences = (text) => [...new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(text)].map((s) => s.segment.trim()).filter(Boolean);
const RUN_ROWS = 'main [data-key^="ui.subagent.run::sub-"]';
const faultStatus = subagentStatus("fault", { fault: "malformed" });
const failedRun = richRuns.runs[4];
/**
 * What each section must say in each state (l10n keys) and what must be there or not (selectors). `open` presses a run first, so
 * its details are measured too.
 */
const SUBAGENT_STATES = {
  "no-endpoint": {
    fixture: { subagent: subagentStatus("no_endpoint"), subagentRuns: { runs: [], dropped: 0 }, endpoints: noEndpoints, subagentRun: null, gatewayApprovals: [] },
    runs: { says: ["no_model_endpoint", "subagents_run_on_your_own_model_apis"], has: ['[data-key^="models.endpoint.add:"]'], rows: 0 },
    models: { has: ['[data-key^="models.endpoint.add:"]'], lacks: ['[data-key^="ui.endpoints.nav::open:"]'] },
    routing: { says: ["limits_of_every_run"], has: ['[data-key^="ui.editor.routing::coding:"]', '[data-key^="subagent.setBudget:"]'] },
  },
  // Every change is off while the stored settings cannot be read, and nothing is shown as "empty" or as deleted.
  fault: {
    fixture: { subagent: faultStatus, subagentRuns: { runs: [], dropped: 0 }, endpoints: { ...noEndpoints, fault: "malformed" }, subagentRun: null, gatewayApprovals: [] },
    runs: { says: ["settings_unreadable", "nothing_was_deleted"], lacks: ['[data-key^="models.endpoint.add:"]', '[data-key^="subagent.enable:"]'] },
    models: { says: ["nothing_was_deleted"], has: ['[data-key^="models.endpoint.add:"][aria-disabled="true"]'] },
    routing: { says: ["settings_unreadable", "nothing_was_deleted"], has: ['[data-key^="subagent.setBudget:"][aria-disabled="true"]', '[data-key^="ui.editor.routing::coding:"][aria-disabled="true"]'] },
  },
  runs: {
    fixture: { subagent: richSubagent, subagentRuns: richRuns, endpoints: richEndpoints, subagentRun: runDetail(failedRun), gatewayApprovals: richGatewayApprovals },
    runs: { says: ["waiting_for_approval"], words: ["common.running", "common.queued", "common.completed", "common.failed", "common.cancelled", "common.interrupted", "common.outcome_unknown"], rows: richRuns.runs.length },
    models: { has: ['[data-key^="ui.endpoints.nav::open:fixture-anthropic:"]', '[data-key^="ui.endpoints.nav::open:fixture-nokey:"]'] },
    routing: { says: ["limits_of_every_run", "denied_paths"], has: ['[data-key^="ui.editor.routing::coding:"]'] },
  },
  // Beside the list from 860px; under that the details take the place of the list, which its Back button brings back.
  "run-open": {
    fixture: { subagent: richSubagent, subagentRuns: richRuns, endpoints: richEndpoints, subagentRun: runDetail(failedRun), gatewayApprovals: richGatewayApprovals },
    runs: { open: failedRun.runId, says: ["it_ended_without_a_result", "usage_and_budget"], words: ["common.failed"] },
  },
};

/** What the section is missing, and what the shared measurements find at the size it has now. */
async function subagentProblems(id, want) {
  return withPage(async (p) => {
    const problems = [];
    const page = await p.eval(`({ text: document.querySelector("main").innerText, active: document.querySelector('main [data-key="ui.subagent.tab:${id}"]')?.getAttribute("aria-selected") })`);
    if (page.active !== "true") problems.push(`the ${id} section is not the selected one`);
    // innerText follows text-transform, so words are compared without case.
    const text = page.text.toLowerCase();
    for (const said of [...(want.says ?? []).flatMap((k) => sentences(t(k))), ...(want.words ?? []).map((k) => words(locale, k))]) if (!text.includes(said.toLowerCase())) problems.push(`does not say "${said}"`);
    for (const s of want.has ?? []) if (!(await p.eval(`!!document.querySelector(${JSON.stringify(s)})`))) problems.push(`no ${s}`);
    for (const s of want.lacks ?? []) if (await p.eval(`!!document.querySelector(${JSON.stringify(`main ${s}`)})`)) problems.push(`unexpected ${s}`);
    const split = await p.eval(SPLIT);
    const instead = want.open !== undefined && split.region < 860;
    const rows = instead ? 0 : want.open !== undefined ? richRuns.runs.length : want.rows;
    const shown = await p.eval(`[...document.querySelectorAll(${JSON.stringify(RUN_ROWS)})].filter((e) => e.getBoundingClientRect().height > 0).length`);
    if (rows !== undefined && shown !== rows) problems.push(`${shown} runs listed, not ${rows}`);
    if (want.open !== undefined) problems.push(...split.problems, ...(split.open ? [] : ["the details of the run are not open"]), ...(split.instead === instead ? [] : [`Back to runs is ${instead ? "missing" : "shown"} at ${split.region}px`]), ...(split.selected.includes(want.open) ? [] : [`the open run is ${split.selected}`]));
    problems.push(...await p.eval(CONTAINMENT), ...await p.eval(GEOMETRY));
    const audit = await p.eval(auditExpression({}));
    problems.push(...audit.issues.map((i) => `${i.kind} ${i.el}: ${i.detail}`));
    return problems;
  });
}

/** On a narrow page the Back button of the open run brings the whole list back. */
async function backToRuns() {
  await withPage((p) => p.eval(`document.querySelector('main [data-split-back] button').click()`));
  await sleep(900);
  const r = await withPage((p) => p.eval(`({ shown: [...document.querySelectorAll(${JSON.stringify(RUN_ROWS)})].filter((e) => e.getBoundingClientRect().height > 0).length, back: !!document.querySelector('main [data-split-back]') })`));
  return r.shown === richRuns.runs.length && !r.back ? [] : [`Back to runs left ${r.shown} runs listed`];
}

async function subagentPart() {
  // The page remembers the open run, so the state that opens one comes last.
  for (const [state, spec] of Object.entries(SUBAGENT_STATES)) {
    await setFixture(ed, spec.fixture);
    for (const theme of themes) {
      await setTheme(ed, theme);
      for (const id of ["runs", "models", "routing"]) {
        const want = spec[id];
        if (want === undefined) continue;
        for (const width of subagentWidths) {
          const name = `subagent-${id}-${state}-${theme}-${width}`;
          const entry = { name, pass: true };
          try {
            // A narrow page has no menus, and pressing the open row of a narrow list closes it: go there and open it while wide.
            await setWebviewSize(ed, 1440, 900);
            await navTo(ed, "subagent", 1200);
            assert(await section(ed, id), `no ${id} section`);
            if (want.open) {
              assert(await withPage((p) => p.eval(`(() => { const b = document.querySelector('main [data-key^="ui.subagent.run::${want.open}:"]'); if (!b) return false; if (b.getAttribute("aria-current") !== "true") b.click(); return true; })()`)), "the run is not listed");
              await sleep(900);
            }
            await setPageWidth(ed, width);
            await sleep(400);
            const problems = await subagentProblems(id, want);
            await screenshot(ed, join(out, `${name}.png`), (await webviewRect(ed)) ?? undefined);
            if (want.open && width < 860) problems.push(...await backToRuns());
            assert(problems.length === 0, problems.slice(0, 6).join(" | "));
          } catch (error) { entry.pass = false; entry.error = String(error.message ?? error); await screenshot(ed, join(out, `${name}-failed.png`)).catch(() => undefined); }
          report.push(entry);
          process.stdout.write(`${entry.pass ? "PASS" : "FAIL"} ${name}${entry.error ? ` ${entry.error}` : ""}\n`);
        }
      }
    }
  }
}

async function formsPart() {
  await setFixture(ed, { runtimes: runtimeFixture });
  for (const route of ROUTES) {
    for (const width of widths) {
      await setWebviewSize(ed, 1440, 900);
      await navTo(ed, route, 1200);
      await setWebviewSize(ed, width, 900);
      await sleep(400);
      const name = `${route}-${width}`;
      const entry = { name, pass: true };
      try {
        const audit = await withPage((p) => p.eval(auditExpression({})));
        assert(audit.issues.length === 0, audit.issues.map((i) => `${i.kind} ${i.el}: ${i.detail}`).slice(0, 5).join(" | "));
        for (const f of await forms()) {
          assert(f.width >= Math.min(f.avail, 360) - 2 && f.right <= f.left + f.avail + 2, `${f.id} form ${Math.round(f.width)}px vs content column ${Math.round(f.avail)}px`);
          assert(f.fieldsOutside.length === 0, `${f.id}: fields outside the form: ${f.fieldsOutside.join(", ")}`);
        }
      } catch (error) { entry.pass = false; entry.error = String(error.message ?? error); }
      report.push(entry);
      await screenshot(ed, join(out, `${name}.png`));
      process.stdout.write(`${entry.pass ? "PASS" : "FAIL"} ${name}${entry.error ? ` ${entry.error}` : ""}\n`);
    }
  }
}

try {
  await sleep(5500);
  await runCommand(ed, "CodeMCP: Open Control Center");
  if (parts.includes("forms")) await formsPart();
  if (parts.includes("subagent")) await subagentPart();
  await clearWebviewSize(ed);
} finally {
  writeFileSync(join(out, "layout-report.json"), JSON.stringify(report, null, 2));
  await close(ed);
}
if (report.some((item) => !item.pass)) process.exitCode = 1;
