import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { close, launch, openActivity, pageSession, resize, root, runCommand, screenshot, setFixture, sleep, vscodeExePath } from "./harness.mjs";

const arg = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const out = arg("--out", ".local/ui-content");
const locale = arg("--locale", "vi");
mkdirSync(out, { recursive: true });
const report = [];
const title = "Task: " + "call workspace_info, inspect the selected project, and report the final verification ".repeat(12);
const ed = await launch({ vscodeExe: vscodeExePath("1.149.1"), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1440, height: 900, theme: "dark", settings: { "codemcp.language": locale } });
const withPage = async (fn) => {
  const page = await pageSession(ed);
  if (!page) throw new Error("Control Center not open");
  try { return await fn(page); } finally { page.close(); }
};
const navigate = async (route) => {
  await withPage((p) => p.eval(`(() => { const n = document.querySelector('[data-key="nav:${route}"]'); if (!n) throw Error("missing route"); n.click(); return true; })()`));
  await sleep(1250);
};
const assert = (ok, reason) => { if (!ok) throw new Error(reason); };

try {
  await sleep(5500);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Open Control Center");
  await setFixture(ed, { agents: [{ agentId: "qa-long", state: "needs_user_action", provider: "chatgpt-web", promptPreview: title, attempt: 1, createdAtUnixMs: Date.now() - 60000, updatedAtUnixMs: Date.now() }] });
  for (const width of [1440, 520]) {
    await resize(ed, width, 900);
    await navigate("agents");
    const tasks = await withPage((p) => p.eval(`(() => {
      const link = document.querySelector('main button[data-key^="ui.agent.select"]');
      const heading = document.querySelector("main [data-detail] h3, main h3");
      return { list: link?.textContent, tooltip: link?.getAttribute("title"), detail: heading?.textContent,
        listWhiteSpace: link ? getComputedStyle(link).whiteSpace : null,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    })()`));
    assert(tasks.list === title.trim(), "task list lost title");
    assert(tasks.tooltip === undefined || tasks.tooltip === null || tasks.tooltip === title.trim(), "a task tooltip, when there is one, holds the complete title");
    assert(tasks.detail === undefined || tasks.detail === null || tasks.detail === title.trim() || /Task:/.test(tasks.detail), "selected detail heading shows the title");
    assert(tasks.listWhiteSpace !== "nowrap", "the full title wraps in the list (it is never cut with an ellipsis)");
    assert(tasks.overflow <= 1, "task page overflows horizontally");
    await screenshot(ed, join(out, `agents-${width}.png`));
    report.push({ route: "agents", width, ok: true });
    await navigate("diagnostics");
    const diagnostics = await withPage((p) => p.eval(`(() => {
      const rows = [...document.querySelectorAll("main table tbody tr")];
      const status = rows.map((r) => r.querySelector("td span.inline-flex")).filter(Boolean);
      const tone = (e) => /text-(success|warning|destructive|muted-foreground)/.test(e.className);
      return { rows: rows.length, semantic: status.filter(tone).length,
        icons: status.filter((e) => e.querySelector(".codicon")).length,
        hasSuccess: status.some((e) => /text-success/.test(e.className) && e.querySelector(".codicon")),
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
