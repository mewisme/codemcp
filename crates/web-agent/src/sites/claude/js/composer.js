/*codemcp:composer*/(()=>{__PRELUDE__
const composers=[...document.querySelectorAll(__COMPOSER__)].filter(visible);if(composers.length!==1)throw new Error('expected one visible composer');const c=composers[0];
const text=(c.innerText||c.textContent||'').replace(/\u00a0|\u200b/g,' ').replace(/\r\n/g,'\n').trim();
return {text,mention_count:0,connector_count:0,mention_attrs:[]};})()
