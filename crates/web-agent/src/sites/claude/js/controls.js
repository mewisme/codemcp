/*codemcp:controls*/(async()=>{__PRELUDE__
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const canon=s=>(s||'').replace(/[\uE000-\uF8FF]/g,'').replace(/\s+/g,' ').trim().toLocaleLowerCase();
const first=el=>canon(((el.innerText||el.textContent||'').split('\n').map(l=>l.trim()).find(l=>l!=='')||''));
const requestedModel=canon(__MODEL__);const requestedEffort=canon(__EFFORT__);
const findButton=()=>{const b=[...document.querySelectorAll(__MODEL_BUTTON__)].filter(visible);if(b.length!==1)throw new Error('model control unavailable or ambiguous');return b[0];};
const open=async()=>{const b=findButton();if(b.getAttribute('aria-expanded')!=='true'){b.click();}for(let i=0;i<40;i++){await sleep(50);const m=[...document.querySelectorAll('[role="menu"]')].filter(visible);if(m.length>=1)return m;}throw new Error('model menu unavailable');};
const radios=menus=>menus.flatMap(m=>[...m.querySelectorAll('[role="menuitemradio"]')]).filter(visible);
let available=[];let modelVerified=requestedModel==='';let effortSupported=false;let effortVerified=requestedEffort==='';
try{
  if(requestedModel!==''){
    let menus=await open();available=radios(menus).map(first).filter(Boolean);
    const rows=radios(menus).filter(el=>first(el).replace(/ [\d.]+$/,'')===requestedModel||first(el)===requestedModel||first(el).startsWith(requestedModel+' '));
    if(rows.length>1)throw new Error('requested model row is ambiguous');
    if(rows.length===1){if(rows[0].getAttribute('aria-checked')!=='true'){rows[0].click();await sleep(250);menus=await open();}
      const again=radios(menus).filter(el=>first(el)===first(rows[0]));modelVerified=again.length===1&&again[0].getAttribute('aria-checked')==='true';}
  }
  if(requestedEffort!==''){
    let menus=await open();
    const trig=[...menus.flatMap(m=>[...m.querySelectorAll('[role="menuitem"]')])].filter(visible).filter(el=>/^effort\b/.test(first(el)));
    if(trig.length===1){effortSupported=true;trig[0].click();await sleep(300);
      menus=[...document.querySelectorAll('[role="menu"]')].filter(visible);
      let rows=radios(menus).filter(el=>first(el).split(' ')[0]===requestedEffort);
      if(rows.length>1)throw new Error('requested effort row is ambiguous');
      if(rows.length===1){if(rows[0].getAttribute('aria-disabled')==='true')throw new Error('requested effort is disabled');
        if(rows[0].getAttribute('aria-checked')!=='true'){rows[0].click();await sleep(300);const m2=await open();const t2=[...m2.flatMap(m=>[...m.querySelectorAll('[role="menuitem"]')])].filter(visible).filter(el=>/^effort\b/.test(first(el)));if(t2.length===1){t2[0].click();await sleep(300);}rows=radios([...document.querySelectorAll('[role="menu"]')].filter(visible)).filter(el=>first(el).split(' ')[0]===requestedEffort);}
        effortVerified=rows.length===1&&rows[0].getAttribute('aria-checked')==='true';}
    }
  }
  return {available_models:available,model_verified:modelVerified,effort_supported:effortSupported,effort_verified:effortVerified};
}finally{try{const b=findButton();if(b.getAttribute('aria-expanded')==='true'){b.click();await sleep(100);}}catch{}}
})()
