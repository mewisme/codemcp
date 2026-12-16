/*codemcp:controls*/(async()=>{__PRELUDE__
// The picker has two views of one menu: `advanced` lists the model radio rows, `simple` shows the selected model and
// its effort slider (the slider announces each position as `Label, k of N.` in a role=status line). Choosing a model
// switches to the simple view and hides the rows (still in the DOM, aria-hidden); the toggle menuitem switches back.
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const norm=s=>(s||'').replace(/\s+/g,' ').trim();
const slug=s=>norm(s).normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\u0111/gi,'d').toLowerCase().replace(/&/g,' ').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'');
const firstLine=el=>norm(((el.innerText||el.textContent||'').split('\n').map(norm).find(l=>l!=='')||''));
const requestedModel=slug(__MODEL__);const requestedEffort=slug(__EFFORT__);
// The picker is drawn a moment after the composer, so it is waited for; it normally sits in the composer's form.
const lookup=()=>{const composers=[...document.querySelectorAll(__COMPOSER__)].filter(visible);if(composers.length!==1)throw new Error('expected one visible composer');const form=composers[0].closest('form');if(!form)throw new Error('composer form missing');const inForm=[...form.querySelectorAll(__EFFORT_CONTROL__)].filter(visible);return inForm.length?inForm:[...document.querySelectorAll(__EFFORT_CONTROL__)].filter(visible);};
const findControl=async()=>{let controls=lookup();for(let i=0;i<24&&controls.length===0;i++){await sleep(250);controls=lookup();}if(controls.length!==1)throw new Error('model/effort control unavailable or ambiguous');return controls[0];};
const isOpen=c=>c.getAttribute('aria-expanded')==='true'||c.getAttribute('data-state')==='open';
const openMenu=async()=>{const c=await findControl();if(!isOpen(c)){c.click();await sleep(300);}const ms=[...document.querySelectorAll(__EFFORT_MENU__)].filter(visible).filter(m=>m.querySelector(__EFFORT_ITEM__)||m.querySelector('[role="slider"]'));const inner=ms.filter(m=>!ms.some(o=>o!==m&&m.contains(o)));if(inner.length!==1)throw new Error('model/effort menu unavailable or ambiguous');return inner[0];};
const view=m=>{const v=[...m.querySelectorAll('[data-model-picker-view]')].concat(m.hasAttribute('data-model-picker-view')?[m]:[]);return v.length?v[0].getAttribute('data-model-picker-view'):'';};
const toggleToAdvanced=async()=>{let m=await openMenu();if(view(m)==='simple'){let t=[];for(let i=0;i<8;i++){m=await openMenu();t=[...m.querySelectorAll('[data-model-picker-view-toggle="true"]')].filter(visible).filter(el=>el.getAttribute('aria-hidden')!=='true');if(t.length>=1)break;await sleep(150);}if(t.length!==1)throw new Error('advanced model picker toggle unavailable or ambiguous');t[0].click();await sleep(300);m=await openMenu();}return m;};
const rowsAny=m=>[...m.querySelectorAll(__EFFORT_ITEM__)].filter(el=>el.isConnected);
const modelRows=m=>rowsAny(m).filter(el=>slug(firstLine(el))===requestedModel);
// The slider announces `Label, k <word> N.` in a role=status line; only the shape (label, number, number) is relied on, not the word.
const position=m=>{const shape=/^(.*),\s*(\d+)\D+(\d+)\D*$/;const el=[...m.querySelectorAll('[role="status"]')].concat([...m.querySelectorAll('*')].filter(e=>e.children.length===0)).find(e=>shape.test(norm(e.textContent)));if(!el)return null;const t=shape.exec(norm(el.textContent));return {label:slug(t[1]),k:Number(t[2]),n:Number(t[3])};};
const press=async(m,key)=>{const s=m.querySelector('[role="slider"]');if(!s)throw new Error('effort slider unavailable');s.focus({preventScroll:true});for(const type of ['keydown','keyup'])s.dispatchEvent(new KeyboardEvent(type,{key,code:key,bubbles:true,cancelable:true}));await sleep(250);};
let available=[];let modelVerified=requestedModel==='';let effortSupported=false;let effortVerified=requestedEffort==='';
try{
  if(requestedModel!==''){
    let m=await toggleToAdvanced();
    available=rowsAny(m).map(firstLine).filter(Boolean);
    const hit=modelRows(m);
    if(hit.length!==1)throw new Error('requested model row unavailable or ambiguous');
    if(hit[0].getAttribute('aria-disabled')==='true')throw new Error('requested model is disabled');
    if(hit[0].getAttribute('aria-checked')!=='true'){hit[0].click();await sleep(400);}
    m=await openMenu();
    const now=modelRows(m);
    modelVerified=now.length===1&&now[0].getAttribute('aria-checked')==='true';
    if(!modelVerified)throw new Error('requested model could not be verified');
  }
  if(requestedEffort!==''){
    let m=await openMenu();
    const slider=m.querySelector('[role="slider"]');
    if(slider){
      effortSupported=true;
      const min=Number(slider.getAttribute('aria-valuemin')),max=Number(slider.getAttribute('aria-valuemax'));
      if(!Number.isSafeInteger(min)||!Number.isSafeInteger(max)||max<min||max-min>8)throw new Error('effort slider range invalid');
      // Visit the positions from where the slider is and stop on the one whose announced label is the requested one.
      let at=position(m);
      for(let step=0;step<=max-min&&(!at||at.label!==requestedEffort);step++){
        const now=Number(m.querySelector('[role="slider"]').getAttribute('aria-valuenow'));
        const key=now<max?'ArrowRight':'ArrowLeft';
        await press(m,key);m=await openMenu();at=position(m);
      }
      if(!at||at.label!==requestedEffort){
        // The label may sit at the other end: scan down from the top.
        for(let i=0;i<=max-min;i++)await press(m,'ArrowLeft');
        m=await openMenu();at=position(m);
        for(let step=0;step<=max-min&&(!at||at.label!==requestedEffort);step++){await press(m,'ArrowRight');m=await openMenu();at=position(m);}
      }
      effortVerified=Boolean(at)&&at.label===requestedEffort;
      if(!effortVerified)throw new Error('requested effort could not be verified');
    }
  }
  return {available_models:available,model_verified:modelVerified,effort_supported:effortSupported,effort_verified:effortVerified};
}finally{try{const c=await findControl();if(isOpen(c)){c.click();await sleep(120);}}catch{}}
})()
