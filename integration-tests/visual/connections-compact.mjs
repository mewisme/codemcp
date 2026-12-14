/* global document, getComputedStyle */
// Real VS Code Webview regression for compact Connections tiles and secondary actions.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { close, launch, openActivity, pageSession, resize, root, runCommand, screenshot, sleep, vscodeExePath } from "./harness.mjs";

const arg=(flag,fallback)=>process.argv.includes(flag)?process.argv[process.argv.indexOf(flag)+1]:fallback;
const locale=arg("--locale","vi"),theme=arg("--theme","dark"),out=arg("--out",".local/ui-connections-compact-"+locale);
mkdirSync(out,{recursive:true});
const report=[];
const assert=(ok,reason)=>{if(!ok)throw Error(reason);};
const ed=await launch({vscodeExe:vscodeExePath("1.149.1"),extensionDevelopmentPath:join(root,"extensions/codemcp"),width:1440,height:900,theme,settings:{"codemcp.language":locale}});
const withPage=async(fn)=>{
  const p=await pageSession(ed);assert(p,"Control Center unavailable");
  try{return await fn(p);}finally{p.close();}
};
const inspect=(function(){
  const box=(el)=>{const r=el.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom};};
  const list=document.querySelector(".page-connections .tile-list");
  if(!list)throw Error("Connections tiles missing");
  const cards=[...list.querySelectorAll(":scope > .row")].map(row=>{
    const main=row.querySelector(".main"), actions=row.querySelector(".actions"), btn=actions.querySelector(".btn");
    return {rect:box(row),main:box(main),actions:box(actions),button:box(btn),
      title:main.querySelector(".title")?.textContent,status:main.querySelector(".badge")?.textContent};
  });
  const related=document.querySelector(".page-connections .buttons.related-actions");
  if(!related)throw Error("Related actions missing");
  const context=document.querySelector(".page-connections .page-inner"),s=getComputedStyle(context);
  return {cards,grid:box(list),columns:getComputedStyle(list).gridTemplateColumns.split(" ").length,
    contentWidth:context.clientWidth-parseFloat(s.paddingLeft)-parseFloat(s.paddingRight),
    related:box(related),relatedButtons:[...related.querySelectorAll(":scope > .btn")].map(box),
    overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth};
}).toString()+"()";
try{
  await sleep(5500);await openActivity(ed,"CodeMCP");await runCommand(ed,"CodeMCP: Open Control Center");
  for(const width of [1600,1440,1000,760,520]){
    await resize(ed,width,900);
    await withPage(p=>p.eval("(() => {const n=document.querySelector('[data-key=\"nav:connections\"]');if(!n)throw Error('Connections nav missing');n.click();return true;})()"));
    await sleep(1100);
    const d=await withPage(p=>p.eval(inspect));
    assert(d.cards.length===4,"Expected four transports");
    assert(d.relatedButtons.length===2,"Expected two related actions");
    assert(d.overflow<=1,"Webview horizontal overflow "+d.overflow);
    if(d.contentWidth>870)assert(d.columns===2,"Expected two columns in wide view");
    if(d.contentWidth<830)assert(d.columns===1,"Expected one column in narrow view");
    for(const c of d.cards){
      assert(c.title?.length>0&&c.status?.length>0,"Card title/status missing");
      assert(c.button.width>90&&c.button.right<=c.rect.right+2,"Configure button squeezed or overflowing");
      if(d.grid.width>510){
        assert(c.actions.x>=c.main.right+8,"Configure should be beside status/description");
        assert(c.rect.height<=168,"Oversized connection tile: "+c.rect.height);
      }else{
        assert(c.actions.y>=c.main.bottom+5,"Configure should stack below content");
        assert(Math.abs(c.button.width-c.actions.width)<3,"Stacked Configure not full width");
      }
    }
    for(const btn of d.relatedButtons){
      assert(btn.right<=d.related.right+2,"Related action overflows");
      if(d.contentWidth>500)assert(btn.width<=242,"Related button too wide");
      else assert(Math.abs(btn.width-d.related.width)<3,"Related button not full width in narrow pane");
    }
    report.push({locale,theme,width,pass:true,columns:d.columns,heights:d.cards.map(c=>Math.round(c.rect.height)),relatedWidths:d.relatedButtons.map(b=>Math.round(b.width))});
    await screenshot(ed,join(out,"connections-"+width+".png"));
    process.stdout.write("PASS "+locale+" "+theme+" "+width+": "+d.columns+" columns, heights "+report.at(-1).heights.join(",")+"px\n");
  }
}finally{
  writeFileSync(join(out,"report.json"),JSON.stringify(report,null,2));
  await close(ed);
}
