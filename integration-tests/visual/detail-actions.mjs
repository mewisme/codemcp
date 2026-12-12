/* global document, getComputedStyle */
// Verify the real Webview renderer keeps Call details actions balanced and responsive.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { close, launch, openActivity, pageSession, resize, root, runCommand, screenshot, sleep, vscodeExePath } from "./harness.mjs";

const arg = (flag, fallback) => process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : fallback;
const locale = arg("--locale", "vi");
const theme = arg("--theme", "dark");
const out = arg("--out", ".local/ui-detail-actions-" + locale);
mkdirSync(out, { recursive: true });
const labels = locale === "vi"
  ? ["Tổng quan", "Đầu vào", "Đầu ra", "Thay đổi", "Dòng thời gian", "Tệp đính kèm"]
  : ["Overview", "Input", "Output", "Changes", "Timeline", "Artifacts"];
const tabs = ["overview", "input", "output", "changes", "timeline", "artifacts"];
const text = locale === "vi" ? "Mở trong trình soạn thảo" : "Open in editor";
const button = (target) => ({ label: text, icon: "go-to-file", action: "trace.openPayload", target });
const blocks = [
  { t: "heading", level: 2, text: "Selected call details" },
  { t: "split", label: "Tool calls and details", primary: [{ t: "text", text: "Select a call to inspect it" }], detail: [
    { t: "heading", level: 3, text: "Call: edit_file" },
    { t: "filters", label: "Call details", items: tabs.map((tab, i) =>
      ({ label: labels[i], action: "ui.trace.tab", target: tab, active: i === 5 })) },
    { t: "list", label: "Stored content", items: [
      { id: "error", title: "Error", subtitle: "Captured · 104 B", actions: [button("trace-qa:error")] },
      { id: "input", title: "Input", subtitle: "Captured · 2 KiB", actions: [button("trace-qa:input")] },
    ] },
    { t: "buttons", label: "Payload actions", items: [button("trace-qa:input")] },
  ] },
];
const shell = { headline: "QA", tone: "neutral", chips: [], nav: [] };
let seq = 700000;
const assert = (ok, why) => { if (!ok) throw new Error(why); };
const report = [];
const ed = await launch({ vscodeExe: vscodeExePath("1.149.1"), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1440, height: 900, theme, settings: { "codemcp.language": locale } });
const withPage = async (fn) => {
  const p = await pageSession(ed);
  assert(p, "Control Center Webview unavailable");
  try { return await fn(p); } finally { p.close(); }
};
const geometry = (function () {
  const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom }; };
  const detail = document.querySelector(".detail-pane");
  const tabs = detail.querySelector('.filters[data-count="6"]');
  const list = detail.querySelector(".list:not(.tile-list)");
  const items = [...list.querySelectorAll(".row.single-action")].map((row) => {
    const main = row.querySelector(".main"), actions = row.querySelector(".actions"), btn = actions.querySelector(".btn");
    return { row: box(row), main: box(main), actions: box(actions), button: box(btn) };
  });
  const compact = detail.querySelector(".buttons.compact-actions");
  const style = getComputedStyle(detail);
  const contentWidth = detail.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  return { detail: { ...box(detail), contentWidth }, tabs: [...tabs.children].map(box), items,
    compact: { outer: box(compact), button: box(compact.querySelector(".btn")) },
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
}).toString() + "()";
try {
  await sleep(5500);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Open Control Center");
  for (const width of [1790, 1440, 760, 520]) {
    await resize(ed, width, 900);
    for (const nested of [false, ...(width === 1790 ? [true] : [])]) {
      const model = { type: "state", seq: ++seq, shell, page: { route: "tools.activity", title: "Activity", blocks } };
      const result = await withPage(async (p) => {
        const expression = '(() => {window.dispatchEvent(new MessageEvent("message",{data:' + JSON.stringify(model) + '})); const d=document.querySelector(".detail-pane"); if(d) d.style.maxWidth=' + JSON.stringify(nested ? "350px" : "none") + ';return true;})()';
        await p.eval(expression);
        return p.eval(geometry);
      });
      assert(result.tabs.length === 6 && result.items.length === 2, "Missing call details controls");
      assert(result.overflow <= 1, "Page overflows horizontally: " + result.overflow);
      const rows = [];
      for (const tab of result.tabs) {
        const group = rows.find((row) => Math.abs(row.y - tab.y) < 3);
        if (group) group.items.push(tab);
        else rows.push({ y: tab.y, items: [tab] });
      }
      assert(rows.every((row) => row.items.length === rows[0].items.length), "Orphan tab: " + rows.map((row) => row.items.length).join("+"));
      const cols = rows[0].items.length;
      const expected = result.detail.contentWidth >= 900 ? 6 : result.detail.contentWidth <= 410 ? 2 : 3;
      assert(cols === expected, "Wrong columns for detail width " + result.detail.width + ": " + cols + " expected " + expected);
      assert(result.tabs.every((tab) => Math.abs(tab.width - result.tabs[0].width) <= 2), "Tab sizes inconsistent");
      for (const item of result.items) {
        assert(item.button.width >= 90 && item.button.right <= item.row.right + 2, "List action overflows row");
        if (item.row.width > 590) {
          assert(item.actions.x >= item.main.right + 5, "Action did not align beside list content");
          assert(item.button.width <= 220, "List action is oversized");
        } else {
          assert(item.actions.y >= item.main.bottom + 3, "Narrow list action did not stack");
          assert(Math.abs(item.button.width - item.actions.width) <= 2, "Stacked list button not full width");
        }
      }
      const c = result.compact;
      if (result.detail.contentWidth <= 410) {
        assert(Math.abs(c.button.width - c.outer.width) <= 3, "Narrow secondary action not full width");
      } else {
        assert(c.button.width <= 222, "Secondary action stretched across the pane");
      }
      report.push({ locale, theme, width, nested, cols, listMode: result.items[0].row.width > 590 ? "side" : "stack", pass: true });
      await screenshot(ed, join(out, "detail-" + width + (nested ? "-nested" : "") + ".png"));
      process.stdout.write("PASS " + locale + " " + theme + " " + width + (nested ? " nested" : "") + ": " + cols + " balanced tabs; action " + report.at(-1).listMode + "\n");
    }
  }
} finally {
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
  await close(ed);
}
