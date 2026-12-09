/*codemcp:menu*/(()=>{__PRELUDE__
const canon=s=>(s||'').replace(/\s+/g,' ').trim().replace(/^@/,'').toLocaleLowerCase();const target=canon(__CONNECTOR__);const appId=__APP_ID__.replace(/^app:\/\//,'');
const c=[...document.querySelectorAll(__COMPOSER__)].filter(visible)[0]||null;
// Primary: the live site's mention list. Enter is allowed only when the HIGHLIGHTED entry is the configured connector.
const sections=[...document.querySelectorAll('[data-mention-section-id]')].filter(visible);
if(sections.length>0){const lit=sections.flatMap(s=>[...s.querySelectorAll('[data-list-navigation-item][aria-current="true"]')]).filter(visible);
if(lit.length!==1)return {menu_visible:false};const el=lit[0];const name=canon((el.innerText||el.textContent||'').split('\n').map(l=>l.trim()).find(l=>l!=='')||'');
if(target===''||name!==target)return {menu_visible:false};if(appId!==''&&(el.getAttribute('data-plugin-impression-id')||'')!==appId)return {menu_visible:false};return {menu_visible:true};}
// Fallback (secondary): any popup-like element outside the composer that starts with the connector name.
const popup=el=>{for(let n=el;n&&n!==document.body;n=n.parentElement){const p=getComputedStyle(n).position;if(p==='fixed'||p==='absolute'||n.matches('[role="listbox"],[role="menu"],[role="option"],[cmdk-root],[data-radix-popper-content-wrapper]'))return true;}return false;};
let seen=0;for(const el of document.body.querySelectorAll('*')){if(++seen>4000)break;if(c&&c.contains(el))continue;if(!visible(el))continue;const t=canon(el.innerText||'');if(t===''||t.length>target.length+80)continue;if(target!==''&&t.startsWith(target)&&popup(el))return {menu_visible:true};}
return {menu_visible:false};})()