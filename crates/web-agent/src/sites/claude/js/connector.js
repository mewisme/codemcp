/*codemcp:connector*/(async()=>{__PRELUDE__
// READ-ONLY: opens the + menu and its Plugins submenu, reads whether the configured connector is switched on, closes
// the menu again. It never clicks a connector row, a toggle or any permission control (only the + control itself and
// the submenu opener are clicked, both of which merely open popups).
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const canon=s=>(s||'').replace(/[\uE000-\uF8FF]/g,'').replace(/\s+/g,' ').trim().toLocaleLowerCase();
const target=canon(__CONNECTOR__).replace(/^@/,'');
const attach=[...document.querySelectorAll(__ATTACH__)].filter(visible);
if(attach.length!==1)throw new Error('expected one attach control');
const btn=attach[0];
const menus=()=>[...document.querySelectorAll('[role="menu"]')].filter(visible);
const rowSel='[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]';
const names=row=>{const out=new Set();for(const el of row.querySelectorAll('span,div')){if(el.children.length===0){const t=canon(el.textContent);if(t)out.add(t);}}for(const img of row.querySelectorAll('[role="img"][aria-label]')){const t=canon(img.getAttribute('aria-label')).replace(/ icon$/,'');if(t)out.add(t);}return out;};
const isTarget=row=>{if(target==='')return false;for(const n of names(row)){if(n===target||n===target+' mcp')return true;}return false;};
const stateOf=row=>{for(const el of [row,...row.querySelectorAll('[role="switch"],[role="checkbox"],input[type="checkbox"],[aria-checked],[aria-pressed],[data-state]')]){const v=el.getAttribute('aria-checked')??el.getAttribute('aria-pressed');if(v==='true')return true;if(v==='false')return false;if(el instanceof HTMLInputElement&&el.type==='checkbox')return el.checked;const s=el.getAttribute('data-state');if(s==='checked'||s==='on')return true;if(s==='unchecked'||s==='off')return false;}
  // Claude's menus draw the check of a switched-on item with an icon glyph (U+E03B: seen on checked radios and checkboxes). A row with no readable state and no glyph stays unknown.
  if(/\ue03b/.test(row.textContent||''))return true;return null;};
let result={matches:0,enabled:null,attention:false,rows:0,tag:'',attributes:[]};
try{
  if(btn.getAttribute('aria-expanded')!=='true'){btn.click();}
  let plugins=null;
  for(let i=0;i<40&&!plugins;i++){await sleep(50);plugins=[...document.querySelectorAll(__PLUGINS__)].filter(visible)[0]||null;}
  if(!plugins)throw new Error('the + menu has no connectors entry');
  if(plugins.getAttribute('aria-expanded')!=='true'){plugins.click();}
  const top=plugins.closest('[role="menu"]');
  let rows=[];
  for(let i=0;i<40;i++){await sleep(50);const subs=menus().filter(m=>m!==top);rows=subs.flatMap(m=>[...m.querySelectorAll(rowSel)]).filter(visible);if(rows.length>0&&i>=4)break;}
  const hit=rows.filter(isTarget);
  result.rows=rows.length;result.matches=hit.length;
  if(hit.length===1){const row=hit[0];result.enabled=stateOf(row);result.attention=/needs attention|reconnect|disconnected|authenticat/i.test(canon(row.textContent));result.tag=row.tagName.toLowerCase();result.attributes=[...row.attributes].map(a=>a.name.slice(0,48)).slice(0,24);}
  return result;
}finally{if(btn.getAttribute('aria-expanded')==='true'){btn.click();await sleep(150);}}
})()
