// Exhaustive component-level responsive audit using the actual Control Center renderer inside VS Code Chromium.
// Sends harmless presentation fixtures to the Webview (no host actions), so every route and action surface is measurable.
// usage: node integration-tests/visual/action-matrix.mjs --locale vi --theme dark --out .local/ui-action-matrix-vi
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { close, launch, openActivity, pageSession, resize, root, runCommand, screenshot, sleep, vscodeExePath } from "./harness.mjs";

const arg = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const locale = arg("--locale", "vi");
const theme = arg("--theme", "dark");
const out = arg("--out", ".local/ui-action-matrix-" + locale);
mkdirSync(out, { recursive: true });
const ROUTES = ["overview", "operations", "permissions", "connections", "authentication", "agents", "managed", "providers", "browser", "telegram", "diagnostics", "about", "settings", "runtimes", "tools.activity", "tools.reviews", "tools.changes", "tools.capabilities", "tools.skills", "tools.memory"];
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
  button("Reinstall…"),
];
const blocks = () => [
  { t: "heading", level: 2, text: "Responsive button layout audit" },
  { t: "buttons", label: "Default actions", items: actions },
  { t: "buttons", label: "Equal actions", layout: "equal", items: actions.slice(0, 4) },
  { t: "buttons", label: "Related actions", layout: "related", items: actions.slice(0, 2) },
  { t: "buttons", label: "Single secondary action", items: [button(medium)] },
  { t: "banner", title: "Important", text: long, tone: "warn", icon: "warning", actions: actions.slice(0, 3) },
  { t: "list", label: "Row actions", items: [{ id: "list-row", title: short, actions: actions.slice(0, 3) }] },
  { t: "list", label: "Workspace actions", items: [{ id: "workspace-qa", title: "codemcp", subtitle: long, actions: [button("Deactivate"), button("Choose workspace…")] }] },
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
const shell = { headline: "Layout audit", tone: "neutral", chips: [], nav: [] };
const ed = await launch({ vscodeExe: vscodeExePath("1.149.1"), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1440, height: 900, theme, settings: { "codemcp.language": locale } });
const report = [];
let sequence = 100_000;
const withPage = async (fn) => {
  const p = await pageSession(ed);
  assert(p, "Webview not available");
  try { return await fn(p); } finally { p.close(); }
};
try {
  await sleep(5500);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Open Control Center");
  const widths = arg("--widths", "1440,760,520").split(",").map(Number);
  for (const width of widths) {
    await resize(ed, width, 900);
    for (const route of process.argv.includes("--debug") ? ["overview"] : ROUTES) {
      const model = { type: "state", seq: ++sequence, shell,
        page: { route, title: route, blocks: blocks() } };
      const stats = await withPage(async (p) => {
        await p.eval(`(() => {
          window.dispatchEvent(new window.MessageEvent("message",{data:${JSON.stringify(model)}}));
          const form = document.createElement("div"); form.className="form";
          const footer=document.createElement("div");footer.className="actions form-actions";
          const make=(text)=>{const b=document.createElement("button");b.className="btn";const s=document.createElement("span");s.textContent=text;b.append(s);return b;};
          footer.append(make(${JSON.stringify(long)}),make(${JSON.stringify(short)}),make(${JSON.stringify(medium)}));
          form.append(footer);document.querySelector(".page-inner").append(form);
          const secret=document.createElement("div");secret.className="secret-line";
          const badge=document.createElement("span");badge.className="badge";badge.textContent="Stored";
          secret.append(badge,make(${JSON.stringify(long)}));form.append(secret);
          const conflict=document.createElement("div");conflict.className="conflict";
          const conflictActions=document.createElement("div");conflictActions.className="actions";
          conflictActions.append(make(${JSON.stringify(short)}),make(${JSON.stringify(long)}));
          conflict.append(conflictActions);form.append(conflict);
          return true;
        })()`);
        return p.eval(`(() => {
          const rect=(e)=>{const r=e.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom};};
          const groups=[...document.querySelectorAll(".page-inner :is(.buttons,.actions,.table-row-actions,.filters,.tabs)")];
          const info=groups.map((el)=>({cls:el.className,rect:rect(el),
            display:getComputedStyle(el).display,items:[...el.children].filter(e=>e.getClientRects().length>0).map(e=>rect(e)),
            controls:[...el.querySelectorAll(".btn, .chip, .tab")].filter(e=>e.getClientRects().length>0).map(e=>({width:rect(e).width,height:rect(e).height,whiteSpace:getComputedStyle(e).whiteSpace,label:e.textContent?.slice(0,95),parent:e.parentElement?.className}))}));
          const multi=[...document.querySelectorAll(".list:not(.tile-list) .row.multi-action")].map(row=>({listWidth:row.closest(".list").clientWidth,main:rect(row.querySelector(".main")),actions:rect(row.querySelector(".actions")),last:rect(row.querySelector(".actions").lastElementChild)}));
          const copy=document.querySelector(".copyrow-controls > .btn");
          return {route:document.querySelector("#main")?.className,
            groups:info,multi,copy:copy?rect(copy):null,
            tableDebug:(()=>{const w=document.querySelector(".table-wrap"); const t=w?.querySelector("table"); return w&&t?{wrap:rect(w),parent:rect(w.parentElement),table:rect(t),overflow:getComputedStyle(w).overflowX,viewport:document.documentElement.clientWidth}:null;})(),
            outside:[...document.querySelectorAll("#main *")].filter(e=>{const r=e.getBoundingClientRect();return r.right>document.documentElement.clientWidth+2 && r.width>0 && !e.closest(".table-wrap");}).slice(0,18).map(e=>({tag:e.tagName,cls:e.className,text:e.textContent?.slice(0,32),right:rect(e).right,width:rect(e).width})),
            overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth};
        })()`);
      });
      const failures=[];
      if (stats.overflow > 1 && stats.outside.length) failures.push("visible page overflow: "+stats.overflow+" "+JSON.stringify(stats.outside));
      if (stats.tableDebug && stats.tableDebug.wrap.right > stats.tableDebug.viewport + 1) failures.push("table scroll container overflows viewport");
      for (const group of stats.groups) {
        if (!["flex","grid"].includes(group.display)) failures.push(group.cls+": layout not flex/grid");
        const items=group.items;
        for (const control of group.controls) {
          if (control.whiteSpace !== "nowrap") failures.push(group.cls+": label can wrap");
          if (control.height > 46) failures.push(group.cls+": tall button "+JSON.stringify(control));
        }
        for (const item of items) {
          if (item.width < 35) failures.push(group.cls+": undersized action");
          if (width > 560 && group.rect.width > 560 && group.cls.includes("fluid-actions") && !group.cls.includes("related-actions") && item.width > 322) failures.push(group.cls+": action exceeds its content-width safety cap: "+item.width);
          if (width > 560 && group.rect.width > 350 && group.cls.includes("form-actions") && item.width > 322) failures.push("form action exceeds its width cap: "+item.width);
          if ((group.cls === "filters" || group.cls === "tabs") && item.width > 262) failures.push("navigation chip too wide: "+item.width);
          if (item.x < group.rect.x - 2 || item.right > group.rect.right + 2) failures.push(group.cls+": outside group");
        }
        for (let n=0;n<items.length;n++) for(let k=n+1;k<items.length;k++){
          const a=items[n],b=items[k];
          if(Math.abs(a.y-b.y)>=3)continue;
          if((group.cls.includes("equal-actions") || group.cls.includes("table-row-actions") || group.cls.includes("data-count")) && Math.abs(a.width-b.width)>3) failures.push(group.cls+": intended equal-width actions differ");
          const left=a.x<b.x?a:b,right=a.x<b.x?b:a;
          if(right.x-left.right<5) failures.push(group.cls+": no button gap");
        }
        if (group.cls.includes("table-row-actions") && items.length === 1 &&
            Math.abs(items[0].width-group.rect.width)>3) failures.push("single table action does not fill row");
      }
      if (!stats.multi.length) failures.push("workspace multi-action row missing");
      for (const m of stats.multi) {
        if (m.listWidth > 600 && m.actions.x < m.main.right + 7) failures.push("wide multi-actions not beside content");
        if (m.listWidth > 600 && m.actions.right - m.last.right > 3) failures.push("unused space after final workspace button: "+(m.actions.right-m.last.right));
        if (m.listWidth <= 600 && m.actions.y < m.main.bottom + 4) failures.push("narrow multi-actions not below content");
      }
      if(!stats.copy || stats.copy.width < 100) failures.push("copy button too narrow");
      report.push({locale,theme,width,route,pass:failures.length===0,groups:stats.groups.length,failures});
      process.stdout.write((failures.length?"FAIL":"PASS")+" "+locale+" "+theme+" "+width+" "+route+
        (failures.length?" "+[...new Set(failures)].join(" | "):"")+"\n");
      if (failures.length) { await screenshot(ed,join(out,`failure-${route.replaceAll(".","-")}-${width}.png`)); }
      else if (["overview","operations","settings","providers","tools.activity"].includes(route)) {
        await screenshot(ed,join(out,`${route.replaceAll(".","-")}-${width}.png`));
      }
    }
  }
} finally {
  writeFileSync(join(out,"action-matrix-report.json"),JSON.stringify(report,null,2));
  await close(ed);
}
if(report.some(r=>!r.pass))process.exitCode=1;
