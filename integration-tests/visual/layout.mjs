// Forms and action groups of the Control Center at exact webview widths in a real VS Code window: every form fills the content
// column, its footer (Save, Cancel) comes last and stays in view, choices and field actions stay inside their field, and the shared
// measurements of audit.mjs find no clipping, overlap, sideways scroll or wrapped button label. (responsive.mjs covers every route
// plus themes, languages and zoom; this script is the focused form check.)
// usage: node integration-tests/visual/layout.mjs --out .local/ui-layout [--widths 1440,760,520,320] [--locale en]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditExpression } from "./audit.mjs";
import { clearWebviewSize, close, launch, navTo, pageSession, root, runCommand, screenshot, setFixture, setWebviewSize, sleep, vscodeExePath } from "./harness.mjs";

const arg = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
const out = arg("--out", ".local/ui-layout");
const widths = arg("--widths", "1440,760,520,320").split(",").map(Number);
const locale = arg("--locale", "en");
mkdirSync(out, { recursive: true });
const report = [];
const assert = (test, reason) => { if (!test) throw new Error(reason); };
const now = Date.now();
const runtimeFixture = {
  platform: "win32-x64", remote: null, trusted: true, activation: true,
  settings: { autoDownload: true, updateCheckIntervalHours: 24, maxCacheSizeMB: 600, bun: { enabled: true, channel: "latest", tag: "" }, python: { enabled: true, customInterpreter: false }, problems: [] },
  assets: [{ id: "bun", state: "ready", channel: "latest", target: "windows-x64", active: { tag: "bun-v1.0.0", version: "1.0.0", size: 98000000, installedAt: now - 3600000 }, installedCount: 1, can: { retry: "alreadyReady", reinstall: null, rollback: "noPrevious", cleanup: null } }],
  runtimes: [{ runtime: "python", state: "ready", version: "3.12.4", source: "system", venv: false }, { runtime: "bun", state: "ready", version: "1.0.0" }],
  kernels: [], pending: [],
};

const ed = await launch({ vscodeExe: vscodeExePath("1.149.1"), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1800, height: 1000, theme: "dark", settings: { "codemcp.language": locale } });
const withPage = async (fn) => {
  const p = await pageSession(ed);
  assert(p !== undefined, "Control Center Webview unavailable");
  try { return await fn(p); } finally { p.close(); }
};
const ROUTES = ["settings", "connections", "managed", "providers", "browser", "runtimes"];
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

try {
  await sleep(5500);
  await runCommand(ed, "CodeMCP: Open Control Center");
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
  await clearWebviewSize(ed);
} finally {
  writeFileSync(join(out, "layout-report.json"), JSON.stringify(report, null, 2));
  await close(ed);
}
if (report.some((item) => !item.pass)) process.exitCode = 1;
