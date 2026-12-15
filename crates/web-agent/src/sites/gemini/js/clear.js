/*codemcp:clear*/(()=>{__PRELUDE__
const composers=[...document.querySelectorAll(__COMPOSER__)].filter(visible);if(composers.length!==1)throw new Error('expected one visible composer');const c=composers[0];c.focus();document.execCommand('selectAll',false);document.execCommand('delete',false);
return {cleared:(c.textContent||'').replace(/\u200b/g,'').trim()===''&&c.querySelectorAll(__MENTION__).length===0};})()
