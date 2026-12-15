/*codemcp:menu*/(()=>{__PRELUDE__
const canon=s=>(s||'').replace(/\s+/g,' ').trim().replace(/^@/,'').toLocaleLowerCase();const target=canon(__CONNECTOR__);const appId=__APP_ID__.replace(/^app:\/\//,'');
// Enter is allowed only when the HIGHLIGHTED entry of the site's mention list is the configured connector. There is no
// generic "a popup that starts with the name" fallback: without a verified highlighted [data-mention-section-id] entry the
// answer is always "not visible".
const sections=[...document.querySelectorAll('[data-mention-section-id]')].filter(visible);
if(sections.length===0)return {menu_visible:false};
const lit=sections.flatMap(s=>[...s.querySelectorAll('[data-list-navigation-item][aria-current="true"]')]).filter(visible);
if(lit.length!==1)return {menu_visible:false};const el=lit[0];const name=canon((el.innerText||el.textContent||'').split('\n').map(l=>l.trim()).find(l=>l!=='')||'');
if(target===''||name!==target)return {menu_visible:false};if(appId!==''&&(el.getAttribute('data-plugin-impression-id')||'')!==appId)return {menu_visible:false};return {menu_visible:true};})()
