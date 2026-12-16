/*codemcp:catalog*/(async()=>{__PRELUDE__
// Read-only: opens the model picker, reads its radio rows and (when the picker has an effort slider) the label of every
// slider position, then puts the slider back where it was and closes the picker. Nothing is sent. A model row is a
// `menuitemradio`; the selected one has `aria-checked=true`. The slider announces each position as `Label, k of N.`.
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const norm=s=>(s||'').replace(/\s+/g,' ').trim();
const slug=s=>norm(s).normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\u0111/gi,'d').toLowerCase().replace(/&/g,' ').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'');
const lines=el=>(el.innerText||el.textContent||'').split('\n').map(norm).filter(Boolean);
// The picker is drawn a moment after the composer, so a page is only called pickerless once it has stayed without one.
const find=()=>[...document.querySelectorAll(__EFFORT_CONTROL__)].filter(visible);
let controls=find();
for(let i=0;i<20&&controls.length===0;i++){await sleep(250);controls=find();}
// A page without a picker (a free plan shows only a `Think` toggle) is an observation, not a failure: nothing to choose.
if(controls.length===0)return {models:[],efforts:[]};
if(controls.length!==1)throw new Error('model picker ambiguous');
const control=controls[0];
const isOpen=()=>control.getAttribute('aria-expanded')==='true'||control.getAttribute('data-state')==='open';
const menu=()=>{const ms=[...document.querySelectorAll(__EFFORT_MENU__)].filter(visible).filter(m=>m.querySelector(__EFFORT_ITEM__)||m.querySelector('[role="slider"]'));return ms.length?ms[ms.length-1]:null;};
const slider=()=>{const m=menu();return m?m.querySelector('[role="slider"]'):null;};
// The slider announces `Label, k <word> N.` in a role=status line; only the shape (label, number, number) is relied on, not the word.
const positionText=()=>{const m=menu();if(!m)return null;const shape=/^(.*),\s*(\d+)\D+(\d+)\D*$/;const el=[...m.querySelectorAll('[role="status"]')].concat([...m.querySelectorAll('*')].filter(e=>e.children.length===0)).find(e=>shape.test(norm(e.textContent)));if(!el)return null;const t=shape.exec(norm(el.textContent));return {label:norm(t[1]),k:Number(t[2]),n:Number(t[3])};};
const press=async(key)=>{const s=slider();if(!s)return;s.focus({preventScroll:true});for(const type of ['keydown','keyup'])s.dispatchEvent(new KeyboardEvent(type,{key,code:key,bubbles:true,cancelable:true}));await sleep(250);};
let models=[];let efforts=[];
try{
  if(!isOpen()){control.click();await sleep(450);}
  const m=menu();
  if(!m)throw new Error('the model picker did not open');
  {
    models=[...m.querySelectorAll(__EFFORT_ITEM__)].filter(visible).map(el=>{const ls=lines(el);const label=ls[0]||'';
      return {id:slug(label),label,note:ls.slice(1).join(' '),aliases:[],selected:el.getAttribute('aria-checked')==='true',locked:el.getAttribute('aria-disabled')==='true'||el.getAttribute('data-disabled')!==null||el.getAttribute('data-locked')==='true'};}).filter(x=>x.id!=='');
    const s=slider();
    if(s){
      const min=Number(s.getAttribute('aria-valuemin')),max=Number(s.getAttribute('aria-valuemax')),start=Number(s.getAttribute('aria-valuenow'));
      if(Number.isSafeInteger(min)&&Number.isSafeInteger(max)&&Number.isSafeInteger(start)&&max>=min&&max-min<8){
        const seen=new Map();
        // Walk to the low end, then up to the high end, reading the announced label at each position.
        for(let i=0;i<=max-min+1&&Number(slider().getAttribute('aria-valuenow'))>min;i++)await press('ArrowLeft');
        for(let pos=min;pos<=max;pos++){const t=positionText();const now=Number(slider().getAttribute('aria-valuenow'));if(t&&!seen.has(now))seen.set(now,t.label);if(pos<max)await press('ArrowRight');}
        // Put the slider back where it was.
        for(let i=0;i<=max-min+1&&Number(slider().getAttribute('aria-valuenow'))!==start;i++)await press(Number(slider().getAttribute('aria-valuenow'))<start?'ArrowRight':'ArrowLeft');
        const current=positionText();
        const restored=Number(slider().getAttribute('aria-valuenow'))===start;
        efforts=[...seen.entries()].sort((a,b)=>a[0]-b[0]).map(([pos,label])=>({id:slug(label),label,note:'',selected:pos===start,locked:false})).filter(e=>e.id!=='');
        if(!restored)throw new Error('the effort slider could not be put back');
      }
    }
  }
}finally{
  try{if(isOpen()){control.click();await sleep(150);}}catch{}
}
return {models,efforts};})()
