// Stress audit of every action surface (button groups, banners, rows, grid actions, filters, tabs, copy) with long translated labels,
// drawn by the real Control Center page inside VS Code from a synthetic host state, at exact webview widths, with the shared
// measurements of audit.mjs (responsive.mjs covers the real pages).
// Sends harmless presentation fixtures to the Webview (no host actions), so every route and action surface is measurable.
// usage: node integration-tests/visual/action-matrix.mjs --locale vi --theme dark --out .local/ui-action-matrix-vi
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditExpression } from "./audit.mjs";
import { clearWebviewSize, close, launch, pageSession, root, runCommand, screenshot, setWebviewSize, sleep, vscodeExePath } from "./harness.mjs";

const arg = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const locale = arg("--locale", "vi");
const theme = arg("--theme", "dark");
const out = arg("--out", ".local/ui-action-matrix-" + locale);
mkdirSync(out, { recursive: true });
const ROUTES = ["overview", "operations", "permissions", "connections", "authentication", "subagent", "browser", "telegram", "diagnostics", "about", "settings", "runtimes", "tools.activity", "tools.reviews", "tools.changes", "tools.capabilities", "tools.skills", "tools.memory"];
const assert = (ok, why) => { if (!ok) throw new Error(why); };
const long = locale === "vi"
  ? "Lưu các thay đổi và kiểm tra trạng thái tất cả công cụ của không gian làm việc hiện tại"
  : "Save changes and verify the status of all tools in the current workspace";
const short = locale === "vi" ? "Làm mới" : "Refresh";
const medium = locale === "vi" ? "Mở chi tiết và xem toàn bộ nhật ký" : "Open details and inspect the complete log";
const button = (label, extra = {}) => ({ label, icon: "gear", route: "overview", ...extra });
const actions = [
  button(short), button(long), button(medium),
  button(locale === "vi" ? "Không thể thực hiện lúc này" : "Currently unavailable", { disabledReason: long }),
  button("Reinstall"),
];
const blocks = () => [
  { t: "heading", level: 2, text: "Responsive button layout audit" },
  { t: "buttons", label: "Default actions", items: actions },
  { t: "buttons", label: "Equal actions", layout: "equal", items: actions.slice(0, 4) },
  { t: "buttons", label: "Related actions", layout: "related", items: actions.slice(0, 2) },
  { t: "buttons", label: "Single secondary action", items: [button(medium)] },
  { t: "banner", title: "Important", text: long, tone: "warn", icon: "warning", actions: actions.slice(0, 3) },
  { t: "list", label: "Row actions", items: [{ id: "list-row", title: short, actions: actions.slice(0, 3) }] },
  { t: "list", label: "Workspace actions", items: [{ id: "workspace-qa", title: "codemcp", subtitle: long, actions: [button("Deactivate"), button("Choose workspace")] }] },
  { t: "list", label: "Single row action", items: [{ id: "single-row", title: medium, subtitle: "Captured · 2 KiB", actions: [button(medium)] }] },
  { t: "list", label: "Card actions", layout: "tiles", items: [{ id: "tile", title: medium, actions: actions.slice(0, 3) }] },
  { t: "grid", label: "Grid actions", head: ["Operation", "State"], rows: [
    { id: "grid-two", cells: [{ text: medium }, { text: "Running" }], actions: actions.slice(0, 2) },
    { id: "grid-one", cells: [{ text: short }, { text: "Done" }], actions: [button(short)] },
  ] },
  { t: "filters", label: "Filters", items: actions.map((b, i) => ({ label: b.label, action: "ui.operation.filterKind", target: String(i), active: i === 0 })) },
  { t: "tabs", label: "Tabs", items: actions.map((b, i) => ({ label: b.label, route: "overview", active: i === 0 })) },
  { t: "copy", label: "Address", text: "https://example.invalid/api/with-a-very-long-url-for-copy" },
];
const shell = { headline: "Layout audit", tone: "neutral", workspace: { name: "demo-project", status: "Active", tone: "ok", icon: "folder" }, activity: { trigger: { status: "Ready", tone: "ok", icon: "pass" }, rows: [], links: [] }, nav: [], find: [] };
const ed = await launch({ vscodeExe: vscodeExePath("1.149.1"), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1800, height: 1000, theme, settings: { "codemcp.language": locale } });
const report = [];
let sequence = 100_000;
try {
  await sleep(5500);
  await runCommand(ed, "CodeMCP: Open Control Center");
  const widths = arg("--widths", "260,320,375,480,760,1440").split(",").map(Number);
  for (const width of widths) {
    for (const route of process.argv.includes("--debug") ? ["overview"] : ROUTES) {
      await setWebviewSize(ed, width, 900);
      const model = { type: "state", seq: ++sequence, shell, page: { route, title: route, blocks: blocks() } };
      const p = await pageSession(ed);
      assert(p, "Webview not available");
      let r, title;
      try {
        // The page draws what the host sends; a synthetic state exercises every action surface with long translated labels.
        await p.eval(`(() => { window.dispatchEvent(new window.MessageEvent("message", { data: ${JSON.stringify(model)} })); return true; })()`);
        await sleep(500);
        title = await p.eval(`document.querySelector("#page-title")?.textContent ?? null`);
        r = await p.eval(auditExpression({ wrapInCellsOver: 48 }));
      } finally { p.close(); }
      const failures = r.issues.map((i) => `${i.kind} ${i.el}: ${i.detail}`);
      // A page that did not draw has nothing to measure and would pass.
      if (title !== route) failures.push(`render: the page title is ${JSON.stringify(title)}, not ${route}`);
      if (r.controls === 0) failures.push("render: no control was measured");
      report.push({ locale, theme, width, route, pass: failures.length === 0, failures });
      process.stdout.write(`${failures.length ? "FAIL" : "PASS"} ${locale} ${theme} ${width} ${route}${failures.length ? ` ${[...new Set(failures)].slice(0, 6).join(" | ")}` : ""}\n`);
      if (failures.length) await screenshot(ed, join(out, `failure-${route.replaceAll(".", "-")}-${width}.png`));
    }
  }
  await clearWebviewSize(ed);
} finally {
  writeFileSync(join(out, "action-matrix-report.json"), JSON.stringify(report, null, 2));
  await close(ed);
}
if (report.some((r) => !r.pass)) process.exitCode = 1;
