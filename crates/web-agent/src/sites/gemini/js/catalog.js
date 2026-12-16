/*codemcp:catalog*/(async()=>{__PRELUDE__
// Read-only: opens the model menu and its thinking-level submenu, reads the rows, and closes both again. Nothing is
// selected and nothing is sent. A row reads `[icon], title, subtitle` (icon `check_small` = selected, `lock` = needs a
// higher plan); a model row carries `data-test-id=bard-mode-option-*`.
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const norm=s=>(s||'').replace(/\s+/g,' ').trim();
const slug=s=>norm(s).normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\u0111/gi,'d').toLowerCase().replace(/&/g,' ').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'');
const lines=el=>(el.innerText||el.textContent||'').split('\n').map(norm).filter(Boolean);
const ICONS=new Set(['check_small','check','done','lock','keyboard_arrow_right']);
const buttons=[...document.querySelectorAll(__MODE_BUTTON__)].filter(visible);
if(buttons.length!==1)throw new Error('model picker unavailable or ambiguous');
const button=buttons[0];
const rows=()=>[...document.querySelectorAll(__MODE_ITEM__)].filter(visible).filter(el=>!el.closest(__COMPOSER__));
const modelRows=()=>{const all=rows();const tagged=all.filter(el=>(el.getAttribute('data-test-id')||'').startsWith('bard-mode-option'));return tagged.length?tagged:all.filter(el=>el.getAttribute('role')==='menuitemradio');};
const describe=el=>{const ls=lines(el);const icons=ls.filter(l=>ICONS.has(l));const body=ls.filter(l=>!ICONS.has(l));const title=body[0]||'';const subtitle=body[1]||'';
  const code=/^\d+(?:\.\d+)?\s+(.+)$/.exec(subtitle);const aliases=[];if(code)aliases.push(slug(code[1]));
  return {id:slug(title),label:title,note:subtitle,aliases,selected:icons.includes('check_small')||icons.includes('check')||icons.includes('done')||el.getAttribute('aria-checked')==='true',locked:icons.includes('lock')||(el.getAttribute('data-test-id')||'').includes('upsell')||el.getAttribute('aria-disabled')==='true'};};
let models=[];let efforts=[];
try{
  if(button.getAttribute('aria-expanded')!=='true'){button.click();await sleep(450);}
  models=modelRows().map(describe).filter(m=>m.id!=='');
  if(models.length===0)throw new Error('the model picker did not open');
  const trigger=rows().filter(el=>el.getAttribute('role')==='menuitem'&&el.hasAttribute('aria-expanded'));
  if(trigger.length===1){
    if(trigger[0].getAttribute('aria-expanded')!=='true'){trigger[0].click();await sleep(450);}
    efforts=rows().filter(el=>el.getAttribute('role')==='menuitemradio'&&!(el.getAttribute('data-test-id')||'').startsWith('bard-mode-option')).map(el=>{const ls=lines(el).filter(l=>!ICONS.has(l));const icons=lines(el).filter(l=>ICONS.has(l));return {id:slug(ls[0]),label:ls[0]||'',note:ls[1]||'',selected:icons.includes('check_small')||el.getAttribute('aria-checked')==='true',locked:icons.includes('lock')||el.getAttribute('aria-disabled')==='true'};}).filter(e=>e.id!=='');
  }
}finally{
  try{if(button.getAttribute('aria-expanded')==='true'){button.click();await sleep(150);}}catch{}
}
return {models,efforts};})()
