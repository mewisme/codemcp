/*codemcp:onboarding*/(()=>{__PRELUDE__
const dialogs=[...document.querySelectorAll('[role="dialog"]')].filter(visible).filter(el=>{const t=(el.innerText||el.textContent||'').replace(/\s+/g,' ');return /Not in history/i.test(t)&&/No model training/i.test(t)&&/Memory off/i.test(t);});
if(dialogs.length>1)throw new Error('Temporary Chat onboarding is ambiguous');
if(dialogs.length===0)return false;
const buttons=[...dialogs[0].querySelectorAll('button')].filter(visible).filter(el=>(el.innerText||el.textContent||'').trim()==='Continue');
if(buttons.length!==1)throw new Error('Temporary Chat onboarding has no exact Continue action');
buttons[0].click();return true;})()