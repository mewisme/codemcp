/*codemcp:menu*/(()=>{__PRELUDE__
const canon=s=>(s||'').replace(/\s+/g,' ').trim().replace(/^@/,'').toLocaleLowerCase();const target=canon(__CONNECTOR__);
// Enter is allowed only when exactly ONE entry of a visible floating list is highlighted and that entry is the
// configured connector. Anything else (no list, several highlighted entries, another connector) is "not visible".
const lists=[...document.querySelectorAll(__LIST__)].filter(visible).filter(l=>!l.closest(__COMPOSER__));
const entries=lists.flatMap(l=>[...l.querySelectorAll(__ENTRY__)]).filter(visible);
if(entries.length===0)return {menu_visible:false};
const lit=entries.filter(e=>e.getAttribute('aria-selected')==='true'||e.getAttribute('aria-current')==='true'||e.getAttribute('data-highlighted')!==null||/\b(active|selected|highlighted|focused)\b/i.test(e.className||''));
if(lit.length!==1)return {menu_visible:false};
const name=canon((lit[0].innerText||lit[0].textContent||'').split('\n').map(l=>l.trim()).find(l=>l!=='')||'');
return {menu_visible:target!==''&&name===target};})()
