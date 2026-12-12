// Geometry regression using the actual Webview stylesheet in real VS Code Chromium.
// The labels are test fixtures; production actions still come from typed presentation blocks.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { close, launch, openActivity, pageSession, resize, root, runCommand, screenshot, sleep, vscodeExePath } from "./harness.mjs";

const arg = (flag, fallback) => process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag)+1] : fallback;
const locale = arg("--locale", "vi");
const out = arg("--out", ".local/ui-operation-actions-" + locale);
mkdirSync(out, { recursive: true });
const labels = locale === "vi"
  ? ["Dừng các tác vụ đủ điều kiện và hủy kích hoạt", "Dọn dẹp các terminal đã hoàn tất", "Xóa log của không gian làm việc này", "Xóa log của tất cả không gian làm việc", "Làm mới", "Dừng...", "Mở nhật ký"]
  : ["Stop eligible & Deactivate", "Clean up completed terminals", "Clear logs of this workspace", "Clear logs of all workspaces", "Refresh", "Stop...", "Open log"];
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const report = [];
const ed = await launch({ vscodeExe: vscodeExePath("1.149.1"), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1440, height: 900, theme: "dark", settings: { "codemcp.language": locale } });
const withPage = async (fn) => {
  const p = await pageSession(ed);
  assert(p, "Control Center is unavailable");
  try { return await fn(p); } finally { p.close(); }
};
try {
  await sleep(5300);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Open Control Center");
  for (const width of [1440,760,520]) {
    await resize(ed, width, 900);
    const metrics = await withPage(async (p) => {
      await p.eval(`(() => {
        document.querySelector("#action-geometry-qa")?.remove();
        const root = document.getElementById("main") ?? document.body;
        const panel = document.createElement("section"); panel.id="action-geometry-qa";
        panel.style.cssText="padding:20px;max-width:100%;min-width:0";
        const heading = document.createElement("h2"); heading.textContent="Operations layout QA / ${locale}";
        panel.append(heading);
        const make = (label, disabled=false) => {
          const button=document.createElement("button"); button.type="button";button.className="btn";
          const ico=document.createElement("span");ico.className="codicon";ico.setAttribute("aria-hidden","true");
          const text=document.createElement("span");text.textContent=label;button.append(ico,text);
          if(!disabled)return button;
          const wrap=document.createElement("span");wrap.className="btn-wrap";wrap.append(button);
          const why=document.createElement("span");why.className="reason";why.textContent="This operation cannot be stopped until ownership is verified.";
          wrap.append(why);return wrap;
        };
        const labels=${JSON.stringify(labels)};
        const toolbar=document.createElement("div");toolbar.className="buttons fluid-actions";
        for(let i=0;i<5;i++)toolbar.append(make(labels[i],i===0));
        panel.append(toolbar);
        const tableWrap=document.createElement("div");tableWrap.className="table-wrap";
        const table=document.createElement("table");const body=document.createElement("tbody");table.append(body);
        for(let n=0;n<2;n++) {
          const tr=document.createElement("tr"),td=document.createElement("td");td.className="cell-actions";
          const row=document.createElement("div");row.className="table-row-actions";
          if(n===0)row.append(make(labels[5]));row.append(make(labels[6]));
          td.append(row);tr.append(td);body.append(tr);
        }
        tableWrap.append(table);panel.append(tableWrap);root.prepend(panel);return true;
      })()`);
      return p.eval(`(() => {
        const box=(e)=>{const r=e.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom};};
        const info=(el)=>({outer:box(el),display:getComputedStyle(el).display,items:[...el.children].map(child=>({
          ...box(child),buttonWidth:box(child.matches(".btn")?child:child.querySelector(".btn")).width,
          label:child.textContent
        }))});
        const toolbar=document.querySelector("#action-geometry-qa .fluid-actions");
        const rows=[...document.querySelectorAll("#action-geometry-qa .table-row-actions")];
        return {toolbar:info(toolbar),rows:rows.map(info),
          overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth};
      })()`);
    });
    assert(metrics.toolbar.display === "flex" && metrics.toolbar.items.length === 5, "Fluid toolbar missing");
    assert(metrics.rows.length === 2 && metrics.rows[0].items.length === 2 && metrics.rows[1].items.length === 1, "Row actions missing");
    assert(metrics.overflow <= 1, "Horizontal overflow");
    const check=(group,label)=>{
      for(const item of group.items) {
        assert(item.width > 60 && item.buttonWidth > 60, label + " has undersized buttons");
        assert(item.x >= group.outer.x-2 && item.right<=group.outer.right+2, label + " exceeds container");
      }
      for(let i=0;i<group.items.length;i++) for(let j=i+1;j<group.items.length;j++){
        const a=group.items[i],b=group.items[j];if(Math.abs(a.y-b.y)>=3)continue;
        assert(Math.abs(a.width-b.width)<=2,label+" widths differ on the same row");
        const left=a.x<b.x?a:b,right=a.x<b.x?b:a;
        assert(right.x-left.right>=7,label+" buttons touch or overlap");
      }
    };
    check(metrics.toolbar,"Toolbar");
    for(const row of metrics.rows){assert(row.display==="grid","Table grid missing");check(row,"Table row");}
    assert(Math.abs(metrics.rows[1].items[0].width-metrics.rows[1].outer.width)<=2,"Lone table button did not expand");
    report.push({locale,width,ok:true,toolbarCount:5,rowActionCounts:[2,1]});
    await screenshot(ed,join(out,"operation-actions-"+width+".png"));
    process.stdout.write("PASS "+locale+" "+width+": fluid toolbar, equal table actions, no overlaps\n");
  }
} finally {
  writeFileSync(join(out,"report.json"),JSON.stringify(report,null,2));
  await close(ed);
}
