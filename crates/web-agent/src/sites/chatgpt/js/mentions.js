/*codemcp:mentions*/(()=>{__PRELUDE__
const norm=s=>(s||'').replace(/\r\n/g,'\n').trim();const canon=s=>(s||'').replace(/\s+/g,' ').trim().replace(/^@/,'').toLocaleLowerCase();
const connector=__CONNECTOR__;const target=canon(connector);const appId=__APP_ID__;const idCanon=v=>(v||'').trim().replace(/^app:\/\//,'');
const composers=[...document.querySelectorAll(__COMPOSER__)].filter(visible);if(composers.length!==1)throw new Error('expected one visible composer');const c=composers[0];
const chips=[...c.querySelectorAll(__MENTION__)];
const matchedOn=el=>{if(target===''||canon(el.getAttribute('app-mention-display-name'))!==target)return [];const on=['app-mention-display-name'];if(appId!==''){const ids=['app-mention-path','data-prompt-link-href'].filter(n=>idCanon(el.getAttribute(n))===idCanon(appId));if(ids.length===0)return [];on.push(...ids);}return on;};
const matched=chips.filter(el=>matchedOn(el).length>0);
const attrNames=el=>[...el.attributes].map(a=>a.name.slice(0,48)).slice(0,24);
const mentionAttrs=chips.slice(0,5).map(el=>({tag:el.tagName.toLowerCase(),attributes:attrNames(el),matched_on:matchedOn(el)}));
const raw=(c.innerText||c.textContent||'').replace(/\u00a0/g,' ');let text=raw;
if(matched.length===1){const display=norm((matched[0].innerText||matched[0].textContent||matched[0].getAttribute('app-mention-display-name')||connector).replace(/\u00a0/g,' ')).replace(/^@/,'');const prefix=[display+' ','@'+display+' '].find(p=>raw.startsWith(p));if(prefix)text=raw.slice(prefix.length);}
return {text:norm(text),mention_count:chips.length,connector_count:(chips.length===1&&matched.length===1)?1:0,mention_attrs:mentionAttrs};})()