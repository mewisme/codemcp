/*codemcp:clear*/(async()=>{__PRELUDE__
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const composers=[...document.querySelectorAll(__COMPOSER__)].filter(visible);if(composers.length!==1)throw new Error('expected one visible composer');const c=composers[0];c.focus();
const empty=()=>(c.textContent||'').replace(/\u200b/g,'').trim()===''&&c.querySelectorAll(__MENTION__).length===0;
if(!empty()){
  // The composer is a Lexical editor: execCommand('delete') is ignored, a cancelable beforeinput over a full selection is what it honours.
  // It applies the change on its own schedule, so the result is polled.
  const sel=getSelection();const range=document.createRange();range.selectNodeContents(c);sel.removeAllRanges();sel.addRange(range);
  c.dispatchEvent(new InputEvent('beforeinput',{inputType:'deleteContentBackward',bubbles:true,cancelable:true}));
  for(let i=0;i<20&&!empty();i++)await sleep(50);
  if(!empty()){document.execCommand('delete',false);for(let i=0;i<10&&!empty();i++)await sleep(50);}
}
return {cleared:empty()};})()
