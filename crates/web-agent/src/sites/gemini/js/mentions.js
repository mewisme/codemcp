/*codemcp:mentions*/(()=>{__PRELUDE__
const norm=s=>(s||'').replace(/\r\n/g,'\n').trim();const canon=s=>(s||'').replace(/\s+/g,' ').trim().replace(/^@/,'').toLocaleLowerCase();
const connector=__CONNECTOR__;const target=canon(connector);const appId=__APP_ID__.replace(/^app:\/\//,'');
const composers=[...document.querySelectorAll(__COMPOSER__)].filter(visible);if(composers.length!==1)throw new Error('expected one visible composer');const c=composers[0];
const chips=[...c.querySelectorAll(__MENTION__)].filter(el=>(el.textContent||'').trim()!=='');
const matchedOn=el=>{if(target===''||canon(el.textContent)!==target)return [];const on=['text'];if(appId!==''){const ids=[...el.attributes].filter(a=>a.value.replace(/^app:\/\//,'')===appId).map(a=>a.name);if(ids.length===0)return [];on.push(...ids);}return on;};
const matched=chips.filter(el=>matchedOn(el).length>0);
const mentionAttrs=chips.slice(0,5).map(el=>({tag:el.tagName.toLowerCase(),attributes:[...el.attributes].map(a=>a.name.slice(0,48)).slice(0,24),matched_on:matchedOn(el)}));
const raw=(c.innerText||c.textContent||'').replace(/\u00a0|\u200b/g,' ');let text=raw;
if(matched.length===1){const display=norm((matched[0].innerText||matched[0].textContent||connector).replace(/\u00a0/g,' ')).replace(/^@/,'');const prefix=[display+' ','@'+display+' ',display,'@'+display].find(p=>raw.trimStart().startsWith(p));if(prefix)text=raw.trimStart().slice(prefix.length);}
return {text:norm(text),mention_count:chips.length,connector_count:(chips.length===1&&matched.length===1)?1:0,mention_attrs:mentionAttrs};})()
