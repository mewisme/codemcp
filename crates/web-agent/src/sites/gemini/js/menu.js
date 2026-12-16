/*codemcp:menu*/(()=>{__PRELUDE__
const canon=s=>(s||'').replace(/\s+/g,' ').trim().replace(/^@/,'').toLocaleLowerCase();const target=canon(__CONNECTOR__);
// Enter is allowed only when exactly ONE entry of a visible floating list is highlighted and that entry is the
// configured connector. Anything else (no list, several highlighted entries, another connector) is "not visible".
const lists=[...document.querySelectorAll(__LIST__)].filter(visible).filter(l=>!l.closest(__COMPOSER__));
const entries=lists.flatMap(l=>[...l.querySelectorAll(__ENTRY__)]).filter(visible);
if(entries.length===0)return {menu_visible:false};
// The page marks the highlighted entry only by a tinted background (VERIFIED): no aria or data attribute exists.
const tinted=e=>{const b=getComputedStyle(e).backgroundColor||'';if(b===''||b==='transparent')return false;const m=/\/\s*([\d.]+)\s*\)$/.exec(b)||/,\s*([\d.]+)\s*\)$/.exec(b);return m?parseFloat(m[1])>0:true;};
const marked=e=>e.getAttribute('aria-selected')==='true'||e.getAttribute('aria-current')==='true'||e.getAttribute('data-highlighted')!==null||tinted(e);
// A list already narrowed to a single entry has one candidate whatever its tint.
const lit=entries.length===1?entries:entries.filter(marked);
if(lit.length!==1)return {menu_visible:false};
const name=canon((lit[0].innerText||lit[0].textContent||'').split('\n').map(l=>l.trim()).find(l=>l!=='')||'');
return {menu_visible:target!==''&&name===target};})()
