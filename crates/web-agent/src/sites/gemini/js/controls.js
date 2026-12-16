/*codemcp:controls*/(async()=>{__PRELUDE__
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const norm=s=>(s||'').replace(/[\uE000-\uF8FF]/g,'').replace(/\s+/g,' ').trim();
const slug=s=>norm(s).normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\u0111/gi,'d').toLowerCase().replace(/&/g,' ').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'');
const lines=el=>(el.innerText||el.textContent||'').split('\n').map(norm).filter(Boolean);
const ICONS=new Set(['check_small','check','done','lock','keyboard_arrow_right']);
const requestedModel=slug(__MODEL__);const requestedEffort=slug(__EFFORT__);
const findButton=()=>{const b=[...document.querySelectorAll(__MODE_BUTTON__)].filter(visible);if(b.length!==1)throw new Error('model picker unavailable or ambiguous');return b[0];};
const isOpen=()=>findButton().getAttribute('aria-expanded')==='true';
const rows=()=>[...document.querySelectorAll(__MODE_ITEM__)].filter(visible).filter(el=>!el.closest(__COMPOSER__));
const isModel=el=>(el.getAttribute('data-test-id')||'').startsWith('bard-mode-option');
const modelRows=()=>{const all=rows();const tagged=all.filter(isModel);return tagged.length?tagged:all.filter(el=>el.getAttribute('role')==='menuitemradio');};
const body=el=>lines(el).filter(l=>!ICONS.has(l));
// The names a model row answers to: its title (`Deeper analysis`), its subtitle (`4 Neon`) and the codename in it (`neon`).
const keys=el=>{const b=body(el);const code=/^\d+(?:\.\d+)?\s+(.+)$/.exec(b[1]||'');return [slug(b[0]),slug(b[1]),code?slug(code[1]):'',slug((b[0]||'')+' '+(b[1]||''))].filter(Boolean);};
const checked=el=>el.getAttribute('aria-checked')==='true'||lines(el).some(l=>l==='check_small'||l==='check'||l==='done');
const locked=el=>el.getAttribute('aria-disabled')==='true'||lines(el).includes('lock')||(el.getAttribute('data-test-id')||'').includes('upsell');
const ensureOpen=async()=>{if(!isOpen()){findButton().click();await sleep(400);}};
const effortTrigger=()=>rows().filter(el=>el.getAttribute('role')==='menuitem'&&el.hasAttribute('aria-expanded'));
const effortRows=()=>rows().filter(el=>el.getAttribute('role')==='menuitemradio'&&!isModel(el));
let available=[];let modelVerified=requestedModel==='';let effortSupported=false;let effortVerified=requestedEffort==='';
try{
  await ensureOpen();
  available=modelRows().map(el=>body(el)[0]||'').filter(Boolean);
  if(requestedModel!==''){
    const hit=modelRows().filter(el=>keys(el).includes(requestedModel));
    if(hit.length>1)throw new Error('requested model row is ambiguous');
    if(hit.length===1){
      if(locked(hit[0]))throw new Error('requested model is locked for this account');
      if(!checked(hit[0])){hit[0].click();await sleep(500);}
    }
    await ensureOpen();
    const now=modelRows().filter(el=>keys(el).includes(requestedModel));
    modelVerified=now.length===1&&checked(now[0]);
  }
  if(requestedEffort!==''){
    await ensureOpen();
    const trigger=effortTrigger();
    if(trigger.length===1){
      if(trigger[0].getAttribute('aria-expanded')!=='true'){trigger[0].click();await sleep(450);}
      const hit=effortRows().filter(el=>slug(body(el)[0])===requestedEffort);
      if(hit.length>1)throw new Error('requested effort row is ambiguous');
      if(hit.length===1){
        effortSupported=true;
        if(locked(hit[0]))throw new Error('requested effort is locked for this account');
        if(!checked(hit[0])){hit[0].click();await sleep(500);}
        await ensureOpen();
        const t2=effortTrigger();if(t2.length===1&&t2[0].getAttribute('aria-expanded')!=='true'){t2[0].click();await sleep(450);}
        const now=effortRows().filter(el=>slug(body(el)[0])===requestedEffort);
        effortVerified=now.length===1&&checked(now[0]);
      }
    }
  }
  return {available_models:available,model_verified:modelVerified,effort_supported:effortSupported,effort_verified:effortVerified};
}finally{try{if(isOpen()){findButton().click();await sleep(150);}}catch{}}
})()
