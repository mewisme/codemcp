// Component-level geometry test for contextual form controls in real VS Code Chromium.
// Covers Reset and Remove beside text, choice, switch and secret fields, plus narrow nested panels.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { close, launch, openActivity, pageSession, resize, root, runCommand, screenshot, sleep, vscodeExePath } from "./harness.mjs";

const arg = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const locale = arg("--locale", "vi");
const theme = arg("--theme", "dark");
const out = arg("--out", ".local/ui-inline-fields-" + locale);
mkdirSync(out, { recursive: true });
const buttonLabel = locale === "vi" ? "Khôi phục giá trị mặc định" : "Reset to default";
const removeLabel = locale === "vi" ? "Xóa dữ liệu đã lưu" : "Remove saved value";
const report = [];
const ed = await launch({ vscodeExe: vscodeExePath("1.149.1"), extensionDevelopmentPath: join(root, "extensions/codemcp"), width: 1440, height: 900, theme, settings: { "codemcp.language": locale } });
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const withPage = async (fn) => {
  const page = await pageSession(ed);
  assert(page !== undefined, "Control Center Webview unavailable");
  try { return await fn(page); } finally { page.close(); }
};
try {
  await sleep(5500);
  await openActivity(ed, "CodeMCP");
  await runCommand(ed, "CodeMCP: Open Control Center");
  for (const width of [1440, 760, 520]) {
    await resize(ed, width, 900);
    const measurements = await withPage(async (page) => {
      await page.eval(`(() => {
        document.querySelector("#inline-field-fixture")?.remove();
        const host = document.querySelector(".page-inner");
        if (!host) throw Error("No Webview page content");
        const fixture = document.createElement("div"); fixture.id="inline-field-fixture";
        const samples = ["text", "choice", "switch", "secret"];
        for (const narrow of [false, true]) {
          const panel = document.createElement("section");
          panel.className = "form"; panel.dataset.qa = narrow ? "nested" : "full";
          if (narrow) panel.style.maxWidth = "400px";
          const title=document.createElement("h3");title.textContent=narrow ? "Narrow panel" : "Full width";
          panel.append(title);
          for (const kind of samples) {
            const field=document.createElement("div");field.className="field";field.dataset.kind=kind;
            const label=document.createElement("label");label.textContent=kind;
            const controlRow=document.createElement("div");controlRow.className="field-control-row";
            const main=document.createElement("div");main.className="field-control-main";
            if (kind==="choice") {
              const choices=document.createElement("div");choices.className="choice-group";
              for (let n=0;n<2;n++) {
                const item=document.createElement("label");item.className="choice";
                const radio=document.createElement("input");radio.type="radio";radio.name="qa-"+narrow;
                const label=document.createElement("span");label.textContent="A long translated option "+n;
                item.append(radio,label);choices.append(item);
              }
              main.append(choices);
            } else if(kind==="switch") {
              const switchRow=document.createElement("div");switchRow.className="switch";
              const copy=document.createElement("div");copy.className="switch-copy";copy.textContent="Enable managed agents";
              const input=document.createElement("input");input.type="checkbox";input.setAttribute("role","switch");
              switchRow.append(copy,input);main.append(switchRow);
            } else {
              const input=document.createElement("input");input.type=kind==="secret"?"password":"text";
              input.value="Current configured value";main.append(input);
            }
            const btn=document.createElement("button");btn.className=kind==="secret"?"btn danger":"btn field-reset";
            const icon=document.createElement("span");icon.className="codicon";
            const text=document.createElement("span");text.textContent=kind==="secret"?${JSON.stringify(removeLabel)}:${JSON.stringify(buttonLabel)};
            btn.append(icon,text);controlRow.append(main,btn);field.append(label,controlRow);panel.append(field);
          }
          fixture.append(panel);
        }
        host.prepend(fixture);
        fixture.scrollIntoView({block:"start"});
        return true;
      })()`);
      return page.eval(`(() => {
        const rect=(node)=>{const r=node.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom};};
        const fields=[...document.querySelectorAll("#inline-field-fixture .field")].map(field=>{
          const row=field.querySelector(".field-control-row");
          const main=field.querySelector(".field-control-main");
          const btn=row.querySelector(":scope > .btn");
          const input=main.querySelector('input[type="text"],input[type="password"]');
          return { kind:field.dataset.kind,panel:field.closest(".form")?.dataset.qa,
            container:rect(row),main:rect(main),button:rect(btn),input:input?rect(input):null,
            columns:getComputedStyle(row).gridTemplateColumns,
          };
        });
        return {fields,overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth};
      })()`);
    });
    assert(measurements.fields.length === 8, "Missing field fixtures");
    assert(measurements.overflow <= 1, "Page overflows horizontally");
    let inline = 0, stacked = 0;
    for (const field of measurements.fields) {
      const {container,main,button,input} = field;
      assert(button.right <= container.right + 2 && button.x >= container.x - 2, field.kind+": button outside field");
      if (input) assert(input.width >= main.width - 2, field.kind+": input is not full width");
      if (container.width > 583) {
        assert(button.x >= main.right + 6 && Math.abs(button.y-main.y) < 4, field.kind+": wide button not beside control");
        inline++;
      } else {
        assert(button.y >= main.bottom + 5 && Math.abs(button.width-container.width) <= 3, field.kind+": narrow button not stacked at full width");
        stacked++;
      }
    }
    assert(stacked >= 4, "Nested panel did not force responsive stacking");
    if(width === 1440) assert(inline >= 4, "Wide form did not show inline actions");
    report.push({locale,theme,width,inline,stacked,pass:true});
    await screenshot(ed,join(out,"field-actions-"+width+".png"));
    process.stdout.write("PASS "+locale+" "+theme+" "+width+": "+inline+" inline, "+stacked+" stacked\n");
  }
} finally {
  writeFileSync(join(out,"report.json"),JSON.stringify(report,null,2));
  await close(ed);
}
