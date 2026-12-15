/*codemcp:controls*/(async()=>{__PRELUDE__
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const canon=s=>(s||'').replace(/[\uE000-\uF8FF]/g,'').replace(/\s+/g,' ').trim().toLocaleLowerCase();
const first=el=>canon(((el.innerText||el.textContent||'').split('\n').map(l=>l.trim()).find(l=>l!=='')||''));
const requestedModel=canon(__MODEL__);
const findButton=()=>{const b=[...document.querySelectorAll(__MODE_BUTTON__)].filter(visible);if(b.length!==1)throw new Error('mode picker unavailable or ambiguous');return b[0];};
const current=()=>{const m=/currently (.+)$/i.exec(findButton().getAttribute('aria-label')||'');return m?canon(m[1]):'';};
const rows=()=>[...document.querySelectorAll(__MODE_ITEM__)].filter(visible).filter(el=>!el.closest(__COMPOSER__));
let available=[];let modelVerified=requestedModel==='';
try{
  if(requestedModel!==''){
    const b=findButton();if(current()!==requestedModel){b.click();await sleep(300);available=rows().map(first).filter(Boolean);
      const hit=rows().filter(el=>first(el)===requestedModel);if(hit.length>1)throw new Error('requested model row is ambiguous');
      if(hit.length===1){hit[0].click();await sleep(400);}}
    modelVerified=current()===requestedModel;
  }
  return {available_models:available,model_verified:modelVerified,effort_supported:false,effort_verified:true};
}finally{try{const b=findButton();if(b.getAttribute('aria-expanded')==='true'){b.click();await sleep(100);}}catch{}}
})()
