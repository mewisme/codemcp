// Verify consistent full-width Webview forms and responsive actions in an actual VS Code window.
// usage: node integration-tests/visual/layout.mjs --out .local/ui-layout
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { close, launch, openActivity, pageSession, resize, root, runCommand, screenshot, setFixture, sleep, vscodeExePath } from "./harness.mjs";

const arg = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const out = arg("--out", ".local/ui-layout");
const widths = arg("--widths", "1440,760,520").split(",").map(Number);
const locale = arg("--locale", "en");
mkdirSync(out, { recursive: true });
const report = [];
const assert = (test, reason) => { if (!test) throw new Error(reason); };
const now = Date.now();
const runtimeFixture = {
  platform: "win32-x64", remote: null, trusted: true, activation: true,
  settings: {
    autoDownload: true, updateCheckIntervalHours: 24, maxCacheSizeMB: 600,
    bun: { enabled: true, channel: "latest", tag: "" },
    python: { enabled: true, customInterpreter: false }, problems: [],
  },
  assets: [{
    id: "bun", state: "ready", channel: "latest", target: "windows-x64",
    active: { tag: "bun-v1.0.0", version: "1.0.0", size: 98000000, installedAt: now - 3600000 },
    installedCount: 1, can: { retry: "alreadyReady", reinstall: null, rollback: "noPrevious", cleanup: null },
  }],
  runtimes: [{ runtime: "python", state: "ready", version: "3.12.4", source: "system", venv: false }, { runtime: "bun", state: "ready", version: "1.0.0" }],
  kernels: [], pending: [],
};

const ed = await launch({ vscodeExe: vscodeExePath("1.149.1"), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1440, height: 900, theme: "dark", settings: { "codemcp.language": locale } });
const withPage = async (fn) => {
  const p = await pageSession(ed);
  assert(p !== undefined, "Control Center Webview unavailable");
  try { return await fn(p); } finally { p.close(); }
};
const routes = { Connections: "connections", Settings: "settings", "Managed Agents": "managed", Providers: "providers", Browser: "browser", "Runtimes & Assets": "runtimes" };
const go = async (label) => {
  await withPage((p) => p.eval(`(() => {
    const target = document.querySelector(${JSON.stringify(`[data-key="nav:${routes[label]}"]`)});
    if (!target) throw new Error("Navigation missing: " + ${JSON.stringify(label)});
    target.click();
    return true;
  })()`));
  await sleep(1000);
};
const inspect = () => withPage((p) => p.eval(`(() => {
  const measure = (node) => {
    const r = node.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
  };
  const forms = [...document.querySelectorAll(".form")].map((form) => {
    const container = form.closest(".settings-content") ?? form.closest(".page-inner");
    const style = getComputedStyle(container);
    const width = container.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const inputs = [...form.querySelectorAll('.field input:not([type="checkbox"]):not([type="radio"]),.field textarea,.field select')].map((el) => ({
      field: el.closest(".field")?.getAttribute("data-field"),
      control: measure(el), main: measure(el.closest(".field-control-main")), fieldRect: measure(el.closest(".field")),
    }));
    const choices = [...form.querySelectorAll(".choice-group")].map((g) => ({
      group: measure(g), items: [...g.querySelectorAll(".choice")].map(measure),
    }));
    const fieldActions = [...form.querySelectorAll(".field-control-row > .btn")].map((btn) => {
      const row = btn.parentElement;
      const main = row.querySelector(".field-control-main");
      return { field: btn.closest(".field")?.getAttribute("data-field"),
        container: measure(row), main: measure(main), button: measure(btn),
        columns: getComputedStyle(row).gridTemplateColumns };
    });
    const orphanActions = form.querySelectorAll(".field > .field-reset, .secret-line > .btn").length;
    return { id: form.getAttribute("data-form"), rect: measure(form), available: width, inputs, choices, fieldActions, orphanActions, lastChild: form.lastElementChild?.className };
  });
  const actions = [...document.querySelectorAll('.page-runtimes .buttons.equal-actions, .page-connections .buttons.related-actions, .page-providers .tile-list .actions, .page-browser .buttons, .page-managed .buttons')].filter((el) => el.getClientRects().length > 0).map((el) => ({
    label: el.getAttribute("aria-label") ?? "provider", rect: measure(el),
    equal: el.classList.contains("equal-actions"), related: el.classList.contains("related-actions"), display: getComputedStyle(el).display,
    buttons: [...el.querySelectorAll(".btn")].map(measure),
  }));
  return { page: document.getElementById("page-title")?.textContent, viewport: document.documentElement.clientWidth,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, forms, actions };
})()`));

try {
  await sleep(5500);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Open Control Center");
  await setFixture(ed, { runtimes: runtimeFixture });
  for (const width of widths) {
    await resize(ed, width, 900);
    for (const label of ["Settings", "Connections", "Managed Agents", "Providers", "Browser", "Runtimes & Assets"]) {
      await go(label);
      const data = await inspect();
      const name = `${label.toLowerCase().replaceAll(/[^a-z]+/g, "-")}-${width}`;
      const entry = { name, pass: true, widths: [], actionCount: data.actions.length };
      try {
        assert(data.overflow <= 1, `horizontal overflow ${data.overflow}px`);
        for (const form of data.forms) {
          assert(Math.abs(form.rect.width - form.available) <= 2, `${form.id} form ${form.rect.width}px vs parent ${form.available}px`);
          assert(form.lastChild?.includes("form-actions"), `${form.id} has content after footer: ${form.lastChild}`);
          for (const field of form.inputs) {
            assert(field.control.width >= field.main.width - 24, `${field.field} input did not fill its available control: ${field.control.width}px / ${field.main.width}px`);
          }
          assert(form.orphanActions === 0, `${form.id} has contextual buttons outside their control row`);
          for (const action of form.fieldActions) {
            assert(action.button.right <= action.container.right + 2, `${action.field} action overflows its row`);
            if (action.container.width > 583) {
              assert(action.button.x >= action.main.right + 6, `${action.field} action not beside the control`);
              assert(Math.abs(action.button.y - action.main.y) <= 3, `${action.field} action top not aligned`);
            } else {
              assert(action.button.y >= action.main.bottom + 4, `${action.field} action did not stack below the control`);
              assert(Math.abs(action.button.width - action.container.width) <= 3, `${action.field} stacked action is not full width`);
            }
          }
          for (const choice of form.choices) {
            assert(choice.items.every((item) => Math.abs(item.width - choice.group.width) <= 2), `${form.id} choice width differs`);
            assert(choice.items.every((item, i) => i === 0 || item.y > choice.items[i - 1].y), `${form.id} choice rows do not stack`);
          }
          entry.widths.push({ id: form.id, width: Math.round(form.rect.width) });
        }
        for (const group of data.actions) {
          if (group.related) continue;
          if (group.equal) assert(group.display === "grid" && group.buttons.length === 4, "runtime actions must form a 4-button grid");
          if (group.buttons.length === 1 && !group.equal && data.viewport > 560 && group.rect.width > 370) assert(group.buttons[0].width <= 322, `${group.label} secondary button should remain content-sized`);
          if (group.buttons.length < 2) continue;
          const row = group.buttons.filter((b) => Math.abs(b.y - group.buttons[0].y) < 3);
          if (group.equal) assert(row.every((b) => Math.abs(b.width - row[0].width) <= 2), `${group.label} intentionally equal-width buttons differ`);
        }
        if (label === "Runtimes & Assets") assert(data.actions.some((a) => a.equal && a.buttons.length === 4), "Bun equal actions missing");
        if (label === "Connections") assert(data.actions.some((a) => a.related), "Connections related actions missing");
      } catch (error) { entry.pass = false; entry.error = String(error.message ?? error); }
      report.push(entry);
      await screenshot(ed, join(out, `${name}.png`));
      process.stdout.write(`${entry.pass ? "PASS" : "FAIL"} ${name}${entry.error ? " "+ entry.error : ""}\n`);
    }
  }
} finally {
  writeFileSync(join(out, "layout-report.json"), JSON.stringify(report, null, 2));
  await close(ed);
}
if (report.some((item) => !item.pass)) process.exitCode = 1;