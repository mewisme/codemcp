// Real VS Code Webview input-border visibility, including theme and viewport changes.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { close, launch, openActivity, pageSession, resize, root, runCommand, screenshot, setTheme, sleep, vscodeExePath } from "./harness.mjs";

const out = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : ".local/ui-search-borders";
mkdirSync(out, { recursive: true });
const themes = ["light", "dark", "hc", "hcLight"];
const routes = ["settings", "tools.activity"];
const widths = [1440, 620];
const report = [];
const ed = await launch({ vscodeExe: vscodeExePath("1.149.1"), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1440, height: 900, theme: "light", settings: { "codemcp.language": "vi" } });
const withPage = async (fn) => {
  const p = await pageSession(ed);
  if (!p) throw new Error("Control Center Webview unavailable");
  try { return await fn(p); } finally { p.close(); }
};
async function navigate(route) {
  await withPage((p) => p.eval(`(() => {
    const target = document.querySelector('[data-key="nav:${route}"]');
    if (!target) throw new Error("Missing route: ${route}");
    target.click(); return true;
  })()`));
  await sleep(850);
}
async function inspect() {
  return withPage((p) => p.eval(`(() => {
    const input = document.querySelector('.page-inner .searchbox input[type="search"]');
    if (!input) throw new Error("Search input unavailable");
    const style = getComputedStyle(input);
    const parent = input.closest('.searchbox');
    const parentRect = parent.getBoundingClientRect();
    const rect = input.getBoundingClientRect();
    const measure = () => { const s = getComputedStyle(input); return { borderColor:s.borderColor, borderWidth:s.borderTopWidth, borderStyle:s.borderTopStyle, outlineColor:s.outlineColor, outlineWidth:s.outlineWidth }; };
    const idle = measure();
    input.focus();
    const focused = measure();
    return { idle, focused, inputWidth: rect.width, available: parentRect.width,
      background: style.backgroundColor,
      focusVisible: input.matches(":focus-visible"),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  })()`));
}
function rgba(s) {
  const srgb = s.match(/^color\(srgb\s+(.+)\)$/);
  if (srgb) {
    const c = srgb[1].replaceAll("/", " ").split(/[\s,]+/).filter(Boolean).map(Number);
    return [c[0] * 255, c[1] * 255, c[2] * 255, c[3] ?? 1];
  }
  const m = s.match(/rgba?\(([^)]+)\)/);
  if (!m) return [0, 0, 0, 0];
  const v = m[1].replaceAll("/", " ").split(/[\s,]+/).filter(Boolean).map(Number);
  return [v[0], v[1], v[2], v[3] ?? 1];
}
function luminance(s) {
  const rgb = rgba(s).slice(0,3).map(v => { const t = v / 255; return t <= 0.04045 ? t / 12.92 : ((t+0.055)/1.055)**2.4; });
  return .2126*rgb[0] + .7152*rgb[1] + .0722*rgb[2];
}
function contrast(a,b) { const x = luminance(a), y = luminance(b); return (Math.max(x,y)+.05)/(Math.min(x,y)+.05); }
try {
  await sleep(5500);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Open Control Center");
  for (const theme of themes) {
    if (theme !== "light") await setTheme(ed, theme);
    for (const width of widths) {
      await resize(ed, width, 900);
      for (const route of routes) {
        await navigate(route);
        const m = await inspect();
        const ratio = contrast(m.idle.borderColor, m.background);
        const entry = { theme, width, route, contrastRatio: +ratio.toFixed(2), ...m };
        report.push(entry);
        if (parseFloat(m.idle.borderWidth) < 1 || m.idle.borderStyle !== "solid" || rgba(m.idle.borderColor)[3] <= .1) throw new Error("Border missing: " + JSON.stringify(entry));
        if ((theme === "light" || theme === "hcLight") && ratio < 2) throw new Error("Light theme border not visible enough: " + JSON.stringify(entry));
        if (m.focusVisible && m.focused.borderColor === m.idle.borderColor && m.focused.outlineWidth === "0px") throw new Error("No focused indicator: " + JSON.stringify(entry));
        if (m.inputWidth < m.available - 3 || m.overflow > 1) throw new Error("Search input is not full width: " + JSON.stringify(entry));
        await screenshot(ed, join(out, `${theme}-${width}-${route.replaceAll(".","-")}.png`));
        process.stdout.write(`PASS ${theme} ${width} ${route}: contrast ${ratio.toFixed(2)}\n`);
      }
    }
  }
} finally {
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
  await close(ed);
}
